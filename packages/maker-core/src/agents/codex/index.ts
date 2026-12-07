/**
 * CodexAgent — 路线 A 完整版 (Phase 1+2+3+4 全打通)。
 *
 * Transport: 自家 AppServerHost (shared codex app-server 子进程 + JSON-RPC NDJSON),
 * 完全取代 @openai/codex-sdk。
 *
 * 能力清单 (vs Phase 1):
 *  - ✅ 基础对话: thread/start + turn/start + turn/interrupt + 7 类 notification 翻译
 *  - ✅ Resume:    thread/resume (Phase 3) — archive→unarchive 真续聊, 不开新 thread
 *  - ✅ Approval:  setRequestHandler 接 commandExecution / fileChange RequestApproval
 *                  → dispatchInteraction (复用 Claude 那条 PermissionPrompt 通道)
 *  - ✅ 运行时切:  setModel / setEffort / setPermissionMode 都生效, 下一 turn 自动透传
 *  - ✅ Fork:      thread/fork(lastTurnId)；分页历史查询原生边界，旧 daemon 回退 rollback
 *  - ✅ oneShot:   走 host 临时 thread (起标题), Phase 4 删 SDK dep 后唯一通路
 *
 * 输出契约:
 *  - AgentSessionHandle 只暴露 provider-neutral 的可选能力，不泄漏 Codex
 *    thread / app-server 协议类型
 *  - 事件流只 emit 已存在的 AgentEvent type union 成员
 *  - renderer 不感知 thread_id / app-server 任何概念
 */

import {
  describeDeviceHostedLinkActivity,
  deviceHostedEnvironmentNote,
  deviceHostedGhostRoster,
  deviceHostedGuestSessionRoot,
  isInsideDeviceHostedRoot,
  stripTrailingSlashes,
} from '../shared/device-hosted.js';
import {
  assertNoCodexUserInstructions,
  CODEX_DEVICE_HOSTED_GUEST_THREAD_CONFIG,
  codexGuestFeatureOverrides,
  listCodexFeatures,
  withoutCodexSpawnModelOverrides,
} from './device-hosted-guest.js';
import { LIBRARY_READ_ROOT, withLibraryNativeReadContext } from '../shared/library-native-read.js';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { structuredPatch } from 'diff';
import { syncCodexArchiveState } from './archive-state.js';
import { readCodexThreadMcpServerTools } from './mcp-server-tools.js';
import { CODEX_ACCOUNT_RATE_LIMITS_TIMEOUT_MS, readAccountRateLimitsWithRefresh } from './app-server/account-rate-limits.js';

import {
  BaseAgent,
  LOCAL_AGENT_CLIENT,
  AUTO_REVIEW_SOURCE_CONTENT,
  INHERITED_CAPABILITY_SELECTION,
  PINNED_SKILL_INVOCATION,
  SELECTED_CODEX_SKILL,
  CodexResumePreparationBlockedError,
  OneShotError,
  AgentNotAuthenticatedError,
  AgentStartupStoppedError,
  AgentStartupResourcesReleasedError,
  AgentStartupCleanupPendingError,
  TurnPermissionPolicyUnsupportedError,
  TurnDispatchRejectedError,
  type AgentSessionHandle,
  type AppliedRemoteRuntimeSelection,
  type RemoteRuntimeAxes,
  type AgentDeps,
  type CodexDownshiftModelRejection,
  type CodexUpstreamCapacitySignal,
  type CodexExtraSpawnConfig,
  type StartSessionOptions,
  type OneShotOptions,
  type PinnedSkillInvocation,
  type RefreshLocalModelsOptions,
  type SendOptions,
  type TurnPermissionPolicy,
  botRuntimeSkillPolicy,
  isolatedBotProfile,
} from '../base-agent.js';
import { skillEntryPath, snapshotDisabledSkillLaunch, currentDisabledSkillLaunchPaths } from '../shared/skill-activation.js';
import {
  buildStartupContextFootprint,
  deriveContextSessionMode,
} from '../shared/context-footprint.js';
import { snapshotManagedSkillGrants } from '../shared/managed-skill-policy.js';
import type { AgentCredentialMode } from '../../interfaces/auth-adapter.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../../interfaces/auth-adapter.js';
import type {
  Capabilities,
  ManualCompactResult,
  EffortDescriptor,
  PermissionModeDescriptor,
} from '../../types/capabilities.js';
import type {
  AgentEvent,
  ForkSdkSessionOptions,
  ForkSdkSessionResult,
  InteractionDecision,
  InteractionRequest,
  InteractionResolver,
  UsageSnapshot,
} from '../../types/events.js';
import { isTerminalAgentErrorEvent, isTurnWatchdogLivenessEvent } from '../../types/events.js';
import type { AuthState, Effort, PermissionMode, UserMessage } from '../../types/common.js';
import type {
  AgentBuiltinCommand,
  ListAgentSkillsOptions,
  ListAgentSkillsResult,
} from '../../types/palette.js';
import type {
  ListCustomizationsOptions,
  ListCustomizationsResult,
} from '../../types/customizations.js';
import type {
  MemoryStatus,
  MemorySetResult,
  MemoryResetResult,
} from '../../types/memory.js';
import type {
  AccountRateLimitsResponse,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
} from '../../types/account-rate-limits.js';
import {
  capabilitySelectionAddedByPlanEdit,
  findCapabilityRouteOverride,
  isCapabilityRouteInvocationAllowed,
} from '../../types/capability-routing.js';
import { createAsyncQueue, type AsyncQueue } from '../shared/async-queue.js';
import {
  assertReviewMessageContentPaths,
  buildReviewReadGrants,
} from '../shared/review-read-scope.js';
import { REVIEW_READ_TOOLS, callReviewReadTool, isWindowsReviewLocalPath, reviewReadDenied } from './review-read-tools.js';
import {
  annotatePermissionRequestForAutoReview,
  composeAutoReviewIntentWithApprovedPlan,
  composeAutoReviewIntentWithClarification,
  createAutoReviewConfirmUndeliveredNotice,
  createAutoReviewUnavailableNotice,
  extractAutoReviewUserIntent,
  appendAutoReviewUserIntent,
  normalizeAutoReviewUserIntent,
  createAutoReviewActionContext,
  createAutoReviewAgentTextTracker,
  isAutoReviewNewUserInput,
  type AutoReviewUserIntent,
  isSystemPermissionDenialReason,
  formatPermissionDenial,
  isPermissionConfirmationTimeoutReason,
  resolveAutoReviewDecision,
  sameAutoReviewAuthority,
  withAutoReviewContext,
  toolAutoReviewAction,
  type AutoReviewDecision,
} from '../shared/auto-review-decision.js';
import type { ReviewableAction } from '../shared/auto-review.js';
import { CONTEXT_OVERFLOW_REASON, llamaContextSizeRejection } from '../shared/context-overflow-error.js';
import { UsageTracker, type UsageSegment } from '../shared/usage-tracker.js';
import { attachLiveGeneration } from '../shared/live-generation-snapshot.js';
import { getDefaultImageResizer } from '../shared/image-resizer.js';
import { formatManagedImageReferences } from '../shared/managed-image-reference.js';
import { REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS } from '../shared/sensitive-credential-paths.js';
import { pickTurnStartStatus, type OneShotState } from '../shared/turn-start-phrases.js';
import {
  OVERLOAD_RETRY_MAX_ATTEMPTS,
  UPSTREAM_OVERLOAD_REASON,
  overloadRetryDelayMs,
  parseOverloadError,
} from '../shared/overload-error.js';
import { isRemoteCompactEncryptedContentError } from '../shared/remote-compact-encrypted-error.js';
import { listCodexModels } from './app-server/list-models.js';
import { buildCodexEnv } from './env-builder.js';
import { codexCommandRustLogExclusion } from './app-server/response-timing.js';
import type { CodexErrorInfo } from './app-server/protocol.js';
import {
  buildCodexBotSkillConfigOverrides,
  buildCodexBotMcpConfigOverrides,
  buildCodexCapabilityConfigOverrides,
  buildCodexCapabilitySkillConfigOverrides,
  buildCodexSessionCapabilityRoutingPolicy,
  mergeCodexSkillConfigOverrides,
  requiresCodexCapabilitySkillDiscovery,
} from './capability-routing.js';
import { scanCodexCustomizations } from './customization-scanner.js';
import { commandExecutionDisplayInput } from './command-display.js';
import { asyncUserInputQuestions } from './async-user-input.js';
import {
  codexUserAgentAtLeast,
  supportsCodexThreadRollback,
  supportsCodexApprovalsReviewerProtocol,
  supportsCodexReadonlyReferenceDirs,
  supportsCodexCapabilityRoutingProtocol,
  supportsCodexResumeExcludeTurns,
  supportsCodexForkExcludeTurns,
  supportsCodexNativeTurnFork,
} from './version-gates.js';
import {
  emptyUserInputResponse,
  rejectedUserInputResponse,
  normalizeRequestUserInputQuestions,
  normalizeDynamicAskUserQuestions,
  questionsToAskUserItems,
  responseFromAskUserAnswers,
  responseFromPermissionDecision,
  dynamicToolResponseFromUserInput,
  userInputQuestionsFingerprint,
  userInputAnswersByPosition,
  responseFromUserInputAnswersByPosition,
  hasSubmittedUserInput,
  formatAskUserContinuationMessage,
  MAX_REQUEST_USER_INPUT_QUESTIONS,
  MAX_REQUEST_USER_INPUT_OPTIONS,
  type UserInputAnswersByPosition,
} from './request-user-input.js';
import {
  dedupeCells,
  extractAliveYieldCellsFromCodexItem,
  extractSettledYieldCellIdsFromCodexItem,
  extractYieldedExecCellsFromCodexItem,
  formatYieldContinuationPrompt,
  type YieldedExecCell,
} from './yielded-exec-cell.js';
import {
  newCodexRuntimeState,
  isAuthRelatedErrorMessage,
  isCodexAccessRejectedError,
  classifyCodexError,
  translateErrorNotification,
  translateItemNotification,
  translateOmittedItem,
  beginCodexGenerationTurn,
  codexGenerationDurationMs,
  finalizeCodexGenerationTurn,
  finishCodexSamplingTurn,
  pauseCodexGeneration,
  resetCodexGenerationTiming,
  codexSpeedSnapshot,
  codexUsageRefreshDue,
  resetCodexSpeed,
  settleCodexSpeedUsage,
  noteCodexResponseEnded,
  noteCodexResponseTiming,
  resumeCodexGeneration,
  translateAgentMessageDelta,
  translateReasoningSummaryTextDelta,
  translateReasoningSummaryPartAdded,
  translateReasoningTextDelta,
  translateAccountRateLimitsUpdated,
  translatePlanUpdatedNotification,
  extractRolloutUpdatePlanFunctionCallEvent,
  finalizeCodexCitationText,
  readCodexSubagentSpawnRegistration,
  type CodexRuntimeState,
} from './translator.js';
import {
  createSubagentLiveCardTracker,
  type SubagentLiveCardUpdate,
  type SubagentSpawnItemPhase,
} from './subagent-live-cards.js';
import {
  TurnRetryTracker,
  RETRY_ESCALATION_MAX_ELAPSED_MS,
  buildBackendUnreachableMessage,
  type OutboundPathFact,
} from './retry-escalation.js';
import {
  CompactionStormTracker,
  buildCompactionStormTerminalError,
} from './compaction-storm.js';
import {
  assertCodexRolloutRewriteSupported,
  readCodexRolloutModelProvider,
  sanitizeCodexForkRolloutFileInPlace,
} from './rollout-sanitize.js';
import { hasCurrentTeammateInstructions, rememberDeliveredTeammateInstructions, teammateRuntimeInstructionItem } from './teammate-runtime-instructions.js';
import { CodexHistoryRecoveryRequiredError, isCodexHistoryRecoveryRequired } from './history-recovery.js';
import { CodexForkError, type CodexForkStage } from './fork-error.js';
import { resolveForkTurnAnchor } from './fork-turn-anchor.js';
import { parseReconnectAttemptMessage, type ReconnectAttempt } from '../shared/network-error.js';
import {
  extractNonSecretErrorSignals,
  isProviderSafetyRefusalError,
  matchesDeterministicUsageExhaustionText,
} from '@cindy/maker-shared/error-redaction';
import { AppServerHost, CodexNativeInitializationStoppedError, type ThreadEventHandlers, type ThreadSubscription } from './app-server/host.js';
import { AppServerRequestTimeoutError, type RequestProgressDeadline } from './app-server/client.js';
import { useCodexHistoryHome, type CodexExternalAuth } from './app-server/external-auth.js';
import {
  isTerminalRateLimitRetryExhaustion,
  TERMINAL_RATE_LIMIT_RETRY_MAX_ATTEMPTS,
  terminalRateLimitRetryDelayMs,
} from './terminal-rate-limit-retry.js';
import { createStdioTransport } from './app-server/stdioTransport.js';
import { parseMcpElicitationForm, mcpElicitationFormContent, mcpElicitationUrl } from './mcp-elicitation.js';
import { CodexInteractionBroker } from './interaction-broker.js';
import { SYSTEM_PROMPT_APPEND as MAKER_CODEX_SYSTEM_PROMPT_APPEND } from './system-prompt-append.js';
import { nativeAutoReviewContinuationConfig } from './native-auto-review-policy.js';
import { sendCodexApprovalFeedback } from './approval-feedback.js';
import { loadMemoryContext } from '../../memory/context.js';
import { MemoryFlushController } from '../../memory/flush-controller.js';
import { resolveMemoryScopeKey } from '../../memory/scope-resolver.js';
import { CODEX_AGENT_COMMANDS } from './commands.js';
import {
  canReuseCodexHostForCredentialMode,
  isCindyProviderCodexRemoteCompactionRoute,
  resolveAgentCredentialMode,
  resolveEffectiveCredentialModeFromAuthSource,
} from '../credential-mode.js';
import {
  Method,
  codexErrorInfoTag,
  type AskForApproval,
  type ApprovalsReviewer,
  type ApprovalDecision,
  type ItemGuardianApprovalReviewCompletedNotification,
  type ItemGuardianApprovalReviewStartedNotification,
  type GuardianWarningNotification,
  type CodexModelListResponse,
  type CommandExecutionRequestApprovalParams,
  type CommandExecutionRequestApprovalResponse,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type DynamicToolSpec,
  type ItemEnvelope,
  type FileChangeRequestApprovalParams,
  type FileChangeRequestApprovalResponse,
  type McpServerElicitationRequestParams,
  type CollaborationModeParam,
  type McpServerElicitationRequestResponse,
  type CodexMcpServerStatusListResponse,
  type PermissionsRequestApprovalParams,
  type PermissionsRequestApprovalResponse,
  type ServerRequestResolvedNotification,
  type SandboxMode,
  type SandboxPolicy,
  type ServiceTier,
  type SkillMetadata,
  type SkillsListResponse,
  type ThreadForkParams,
  type ThreadForkResponse,
  type ThreadRollbackParams,
  type ThreadRollbackResponse,
  type ThreadBackgroundTerminalsListResponse,
  type ThreadTurnsListParams,
  type ThreadTurnsListResponse,
  type ThreadResumeParams,
  type ThreadResumeResponse,
  type ThreadSettings,
  type ThreadSettingsUpdateParams,
  type ThreadSettingsUpdateResponse,
  type ThreadStartParams,
  type ThreadStartResponse,
  type ToolRequestUserInputParams,
  type ToolRequestUserInputQuestion,
  type ToolRequestUserInputResponse,
  type TokenUsageBreakdown,
  type TurnPlanUpdatedNotification,
  type TurnStartParams,
  type TurnStartResponse,
  type UserInput,
} from './app-server/protocol.js';

interface TurnReplayRetryPolicy {
  kind: 'capacity' | 'terminal-rate-limit';
  maxAttempts: number;
  delayMs: (attempt: number) => number;
}

const CAPACITY_RETRY_POLICY: TurnReplayRetryPolicy = {
  kind: 'capacity',
  maxAttempts: OVERLOAD_RETRY_MAX_ATTEMPTS,
  delayMs: overloadRetryDelayMs,
};

const TERMINAL_RATE_LIMIT_RETRY_POLICY: TurnReplayRetryPolicy = {
  kind: 'terminal-rate-limit',
  maxAttempts: TERMINAL_RATE_LIMIT_RETRY_MAX_ATTEMPTS,
  delayMs: terminalRateLimitRetryDelayMs,
};

type CodexEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

const CODEX_MINIMAL_EFFORT_MODELS = new Set([
  'bytedance-seed/seed-2.1-pro',
  'z-ai/glm-5.2',
  // Muse Wonder：XD Gateway ID 与 Meta Model API 官方 ID（自定义连接经 alias 继承同一档位）。
  'meta/muse-wonder-1.0',
  'muse-wonder-1.0',
]);

/**
 * item.type → chip status 文案 (对齐 claude-code 6 类). null = 该 item 不触发 chip 切换
 * (imageView/plan/userMessage/hookPrompt 等是 completed-only 或 UI 不暴露的 item)。
 */
function statusTextForItem(item: { type?: string; command?: string; tool?: string; kind?: string }): string | null {
  switch (item.type) {
    case 'reasoning':            return 'Thinking...';
    case 'agentMessage':         return 'Generating...';
    case 'commandExecution': {
      // command 首词在 Windows 下可能是 `"C:\\...\\powershell.exe"` 完整路径带引号 —
      // 直接拿会刷出超长 chip。剥引号 → 取 basename → 去 .exe 后缀, 显示 `powershell running...`。
      const firstToken = (item.command ?? '').trim().split(/\s+/)[0] ?? '';
      const unquoted = firstToken.replace(/^["']|["']$/g, '');
      const basename = unquoted.split(/[\\/]/).pop() || '';
      const head = basename.replace(/\.exe$/i, '') || 'shell';
      return `${head} running...`;
    }
    case 'fileChange':           return 'Editing files...';
    case 'mcpToolCall':          return `${item.tool ?? 'mcp'} running...`;
    case 'dynamicToolCall':      return `${item.tool ?? 'tool'} running...`;
    case 'collabAgentToolCall':  return `${item.tool ?? 'agent'} running...`;
    // interacted/interrupted 活动(followup/send/interrupt 的伴生事件)不是新代理
    // 启动,不闪启动状态 —— itemStarted 在 translator 静默这些 kind 之前就会推 chip。
    case 'subAgentActivity':     return item.kind === 'started' ? 'Spawning agent...' : null;
    case 'webSearch':            return 'Searching web...';
    case 'imageGeneration':      return 'Generating image...';
    case 'contextCompaction':    return 'Compacting...';
    default:                     return null;
  }
}

/**
 * maker Effort → Codex app-server 可透传档。
 *
 * Seed 2.1 Pro、GLM-5.2 与 Muse Wonder 的官方档位包含 minimal，原样下发；其他模型继续
 * 把 minimal 收敛到 low。max / ultra 直接透传，不再静默降级为 xhigh(issue #352)。
 * 某模型是否真支持某档位由目录 efforts 与 UI/reconcile 门控保证。
 */
function clampEffortForCodex(model: string, e: Effort | null): CodexEffort | undefined {
  // Desktop's persisted no-effort sentinel is an empty string, not a Codex enum.
  // Keep it in session state, but let app-server use its default on the wire.
  if (!e) return undefined;
  if (e === 'minimal' && !CODEX_MINIMAL_EFFORT_MODELS.has(model)) return 'low';
  return e;
}

/**
 * A resumed thread can echo an empty effort (`null` / `''` / `'none'`) from
 * thread/settings. That is "not carried on this snapshot", not a user choice
 * to drop the level already stored on the task. An explicit level still wins,
 * including a later setEffort on this turn.
 */
function isStoredCodexEffort(value: unknown): value is Effort {
  return value === 'minimal'
    || value === 'low'
    || value === 'medium'
    || value === 'high'
    || value === 'xhigh'
    || value === 'max'
    || value === 'ultra';
}

function reconcileMutableEffortFromThreadSettings(
  current: Effort | null,
  reported: unknown,
): Effort | null {
  // null / '' / 'none' / anything outside the stored levels: keep the task's level.
  if (!isStoredCodexEffort(reported)) return current;
  // A persisted no-effort choice stays empty; a server default must not fill it.
  if (!current) return current;
  return reported;
}

function normalizeTailTurnsToDrop(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/**
 * Codex app-server 对分页线程(0.153+ 的 SQLite 索引历史)拒绝 thread/rollback:
 * JSON-RPC -32600 "paginated threads do not support thread/rollback"。原地回退
 * 遇到它要改走 thread/fork(lastTurnId) 绕行(#4421),其它错误照常上抛。
 */
export function isCodexPaginatedRollbackUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /paginated threads? do(?:es)? not support thread\/rollback/i.test(message);
}

/**
 * Codex 0.156.0 起 app-server 移除了 deprecated 的 thread/rollback(openai/codex#44915,
 * 官方指引改用 thread/revert / thread/fork)。老客户端仍调它时 daemon 走通用未知方法
 * 拒绝:JSON-RPC -32600 "Invalid request: unknown variant `thread/rollback`, expected
 * one of ..."(#4994)。这类错误与分页拒绝同样意味着「原地回退不可用」,要改走
 * thread/fork(lastTurnId) 而不是裸抛成「编辑重发失败,请重试」。
 */
export function isCodexRollbackMethodRemovedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /unknown variant [`'"]?thread\/rollback[`'"]?/i.test(message);
}

/** thread/rollback 因分页线程或运行时已移除而不可用,都应改走原生 turn 边界 fork。 */
export function isCodexRollbackUnavailableError(error: unknown): boolean {
  return isCodexPaginatedRollbackUnsupportedError(error) || isCodexRollbackMethodRemovedError(error);
}

function normalizeNativeForkTurnId(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function nativeForkAnchorAgentMeta(threadId: string, turnId: string): Record<string, unknown> {
  return {
    nativeForkAnchor: {
      agentKind: 'codex',
      sdkSessionId: threadId,
      kind: 'turn',
      id: turnId,
    },
  };
}

function prefixId(value: string | undefined): string | undefined {
  return value ? value.slice(0, 8) : undefined;
}

function isRemoteLikePath(p: string): boolean {
  return p.startsWith('/') && process.platform === 'win32';
}

function buildCodexDeveloperInstructions(parts: {
  makerMemoryRules?: string;
  ghostRosterPrompt?: string;
  runtimeSystemPrompt?: string;
  makerMemoryIndex?: string;
  botProfilePrompt?: string;
  botProfileContextPrompt?: string;
  botUserProfilePrompt?: string;
  userPrompt?: string;
  answerDeliveryPrompt?: string;
}): string {
  return [
    parts.botProfilePrompt,
    parts.answerDeliveryPrompt,
    MAKER_CODEX_SYSTEM_PROMPT_APPEND,
    parts.makerMemoryRules,
    parts.ghostRosterPrompt,
    parts.botProfileContextPrompt,
    parts.runtimeSystemPrompt,
    parts.makerMemoryIndex,
    parts.botUserProfilePrompt,
    parts.userPrompt,
  ]
    .filter((s): s is string => !!s && s.trim().length > 0)
    .join('\n\n');
}

/**
 * Build the host-map key for a (potentially remote) session.
 *
 * The CodexAgent keeps one `AppServerHost` per "target" — local spawn vs
 * each distinct remote ssh host. Reusing a host across sessions in the same
 * target is load-bearing: the codex app-server caches initialize state +
 * keeps a single thread namespace per process, so two sessions on the same
 * remoteHostId MUST land on the same host instance.
 *
 * Empty / undefined / null / falsy remoteHostId → 'local' (a missing remote
 * id is always interpreted as "run on this machine", never as a sentinel
 * remote alias).
 *
 * Exported as a module-level pure function so the routing rule has unit
 * coverage independent of the CodexAgent class (which is otherwise hard to
 * instantiate without full host deps).
 */
export function hostKey(remoteHostId?: string | null): string {
  return remoteHostId ? `remote:${remoteHostId}` : 'local';
}

/** Preserve legacy identities unless the concrete route excludes official OAuth. */
export function codexLocalAuthHostIdentity(key: string, policy?: 'isolated' | 'legacy-shared'): string {
  return policy === 'isolated' ? `${key}:external-auth` : key;
}

/** One identity calculation for initial creation, route reselection and writer handoff. */
function localSessionHostIdentity(input: {
  sessionId: string;
  remoteHostId?: string;
  accountSessionHost: boolean;
  accountProviderId?: string;
  reviewMode: boolean;
  customContext: boolean;
  storage?: { sqliteHome: string; historyHome: string };
  policy: 'isolated' | 'legacy-shared';
  environmentIdentity?: string;
  /** 受邀者会话用独立的 CODEX_HOME，每个任务一个 app-server(同一受邀者目录可被多个任务共用)。 */
  guestSession?: boolean;
}): string {
  const base = input.accountSessionHost
    ? `local-account:${input.accountProviderId ?? 'openai'}:session:${input.sessionId}`
    : input.guestSession ? `${LOCAL_GUEST_HOST_PREFIX}${input.sessionId || randomUUID()}`
    : input.reviewMode ? localReviewHostKey(input.sessionId)
      : input.customContext ? localCustomContextHostKey(input.sessionId) : hostKey(input.remoteHostId);
  return codexLocalAuthHostIdentity(base + (input.environmentIdentity ? `:environment:${input.environmentIdentity}` : '') + (input.storage
    ? `:storage:${input.storage.sqliteHome}:history:${input.storage.historyHome}` : ''), input.policy);
}

const LOCAL_CONTROL_PLANE_HOST_PREFIX = 'local-control:';
/** 受邀者(供应商分享)任务的 app-server：独立 CODEX_HOME，随任务关闭退役。 */
const LOCAL_GUEST_HOST_PREFIX = 'local-guest:';
// One bridge is shared by every local host, including account and utility hosts.
const LOCAL_MCP_REFRESH_KEY = 'local-mcp-refresh';
const LOCAL_CONFIGURATION_CHANGE_KEY = LOCAL_MCP_REFRESH_KEY;
class LocalResumeTimeoutError extends Error {}

// Only raised before a caller sends a thread RPC; safe to select a fresh route.
class CodexRouteSelectionChangedError extends Error {
  constructor(message = 'Codex route changed during startup', readonly retryable = true) { super(message); }
}

async function awaitCodexRouteSelection<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

const CODEX_MODEL_LIST_RPC_TIMEOUT_MS = 20_000;
const CODEX_MODEL_REFRESH_DEADLINE_MS = 20_000;

function localControlPlaneHostKey(credentialMode: AgentCredentialMode): string {
  return `${LOCAL_CONTROL_PLANE_HOST_PREFIX}${credentialMode}`;
}

function isLocalControlPlaneHostKey(key: string): boolean {
  return key.startsWith(LOCAL_CONTROL_PLANE_HOST_PREFIX);
}

/**
 * 一次性 fork host key。thread/fork 的响应体与源 thread 历史成正比、无上界,
 * 不能与正在服务活跃 session 的共享 host 同进程 —— 单条超限 NDJSON 会熔断整条
 * 连接,把无关 session 一起拖下水(故障半径隔离,见 forkSdkSession)。
 * 随机后缀保证并发 fork 互不复用。
 */
const LOCAL_FORK_HOST_PREFIX = 'local-fork:';

function localForkHostKey(): string {
  return `${LOCAL_FORK_HOST_PREFIX}${randomUUID()}`;
}

function isLocalForkHostKey(key: string): boolean {
  return key.startsWith(LOCAL_FORK_HOST_PREFIX);
}

/** Review threads use a one-session app-server so native Codex memory cannot leak in. */
const LOCAL_REVIEW_HOST_PREFIX = 'local-review:';
/** Codex Desktop's built-in Apps server has no user-configurable MCP transport. */
const CODEX_APPS_MCP_SERVER_NAME = 'codex_apps';

function localReviewHostKey(sessionId: string): string {
  return `${LOCAL_REVIEW_HOST_PREFIX}${sessionId || randomUUID()}`;
}

function isLocalReviewHostKey(key: string): boolean {
  return key.startsWith(LOCAL_REVIEW_HOST_PREFIX);
}

function isLocalMemorySessionHostKey(key: string): boolean {
  return !key.startsWith('remote:') &&
    !isLocalControlPlaneHostKey(key) &&
    !isLocalForkHostKey(key) &&
    !isLocalReviewHostKey(key);
}

/** Explicit custom windows need a static catalog, so each such session gets its own app-server. */
const LOCAL_CUSTOM_CONTEXT_HOST_PREFIX = 'local-custom-context:';

function localCustomContextHostKey(sessionId: string): string {
  return `${LOCAL_CUSTOM_CONTEXT_HOST_PREFIX}${sessionId || randomUUID()}`;
}

function isLocalCustomContextHostKey(key: string): boolean {
  return key.startsWith(LOCAL_CUSTOM_CONTEXT_HOST_PREFIX);
}

/**
 * maker permissionMode → app-server { approvalPolicy, approvalsReviewer, sandbox }。
 *
 * Phase 2 起 'ask' 走 'on-request' — server 真发 CommandExecutionRequestApproval,
 * 我们 setRequestHandler 接住转 dispatchInteraction → UI 弹 PermissionPrompt。
 */
type CodexPermissionConfig = {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
  approvalsReviewer?: ApprovalsReviewer;
};
function mapPermissionToCodex(
  permissionMode: string | undefined,
  approvalsReviewerProtocolSupported: boolean,
  approvalsReviewerRouteSupported: boolean,
): CodexPermissionConfig {
  const manualApprovalConfig: CodexPermissionConfig = {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    ...(approvalsReviewerProtocolSupported ? { approvalsReviewer: 'user' } : {}),
  };
  // 严格 kebab-case (v2.rs serde rename_all="kebab-case"), camelCase 会被 server -32600 reject
  switch (permissionMode) {
    case 'bypassPermissions':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
    case 'auto':
      if (!approvalsReviewerProtocolSupported || !approvalsReviewerRouteSupported) {
        // 旧 app-server 或未验证 reviewer 模型路由时回退到人工 on-request。
        // 不能用 untrusted:它拒绝 require_escalated,即使用户批准普通命令,
        // 网络/沙箱外写入仍会留在受限 sandbox 内。新版协议显式写 user,
        // 还可覆盖恢复 thread 中 sticky 的 auto_review;旧版则安全省略未知字段。
        return manualApprovalConfig;
      }
      // Codex app-server 原生 auto_review 与 Claude Auto 的分工一致:
      // 常规 workspace 动作直接执行,越界动作交给内置 reviewer 判断,而不是交给 UI。
      // workspace-write 仍是硬安全边界; auto_review 只替换审批者,不扩大沙箱。
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' };
    default:
      return manualApprovalConfig;
  }
}

const READONLY_REFERENCES_PERMISSION_PROFILE = 'cindy-readonly-references';
const REVIEW_PERMISSION_PROFILE = 'cindy-review-readonly';
const REVIEW_CREDENTIAL_GLOB_DENIES: Record<string, 'deny'> = Object.fromEntries(
  REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS.map((pattern) => [pattern, 'deny'] as const),
);

function quoteReviewConfigSegment(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function renderReviewConfigSegment(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : quoteReviewConfigSegment(value);
}

function pluginIdFromCodexSkillPath(skillPath: string): string | null {
  const segments = skillPath.replace(/\\/g, '/').split('/');
  for (let index = 0; index < segments.length; index += 1) {
    if (
      segments[index] === 'plugins' &&
      segments[index + 1] === 'cache' &&
      segments[index + 2] &&
      segments[index + 3]
    ) {
      return `${segments[index + 3]}@${segments[index + 2]}`;
    }
    if (
      segments[index] === 'bundled-marketplaces' &&
      segments[index + 1] &&
      segments[index + 2] === 'plugins' &&
      segments[index + 3]
    ) {
      const marketplace = segments[index + 1].replace(/\.staging-[^/]+$/, '');
      return `${segments[index + 3]}@${marketplace}`;
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hasCodexMcpTransport(value: unknown): boolean {
  const config = asRecord(value);
  return [config.command, config.url].some(
    (transport) => typeof transport === 'string' && transport.trim().length > 0,
  );
}

/**
 * SandboxMode (thread/start 用 kebab enum) → SandboxPolicy (turn/start 用 tag union)。
 * 两者**字段名 + 类型都不一样**, 是 Codex 协议的不对称设计 — turn/start 接 SandboxPolicy
 * 让 server 能在 turn 中途切换更细粒度的沙盒配置。
 *
 * 简单映射: 各模式取默认值 (server 端字段都有 #[serde(default)], 省略即可)。
 *
 * extraWritableRoots: 仅 workspaceWrite 模式生效, 把 workspace 之外的额外路径加进
 * 可写白名单, 让 apply_patch 不被 "writing outside of the project" 预检拦掉。
 * 当前用途: 把 <CODEX_HOME>/memories/ 加进去, 让 codex 自家 MemoryTool 的写入流程
 * (model 用 apply_patch 改 memory_summary.md / MEMORY.md) 不撞预检。
 */
function sandboxModeToPolicy(mode: SandboxMode, extraWritableRoots: string[] = []): SandboxPolicy {
  switch (mode) {
    case 'danger-full-access':
      return { type: 'dangerFullAccess' };
    case 'read-only':
      return { type: 'readOnly' };
    case 'workspace-write':
      return {
        type: 'workspaceWrite',
        ...(extraWritableRoots.length > 0 ? { writableRoots: extraWritableRoots } : {}),
      };
  }
}

/** maker InteractionDecision.behavior → Codex ApprovalDecision (camelCase serde)。 */
function mapBehaviorToApproval(behavior: 'allow' | 'deny'): ApprovalDecision {
  return behavior === 'allow' ? 'accept' : 'decline';
}

const ASK_USER_DYNAMIC_TOOL_NAMESPACE = 'cindy';
const LEGACY_ASK_USER_DYNAMIC_TOOL_NAMESPACE = 'xdt_maker';
const ASK_USER_DYNAMIC_TOOL_NAME = 'ask_user_question';
const ASK_USER_DYNAMIC_TOOL_CANONICAL_NAME =
  `${ASK_USER_DYNAMIC_TOOL_NAMESPACE}__${ASK_USER_DYNAMIC_TOOL_NAME}`;
const CODEX_SUBAGENT_ASK_USER_QUESTION_DENIAL_MESSAGE =
  'User questions are only available to the root agent. Report the question to the parent agent, which can decide whether to ask the user.';
const CODEX_SUBAGENT_NATIVE_USER_INPUT_DENIAL_MESSAGE =
  `[System — not a user answer] ${CODEX_SUBAGENT_ASK_USER_QUESTION_DENIAL_MESSAGE}`;
const DISABLE_ASK_USER_DYNAMIC_TOOL_FALLBACK = process.env.XDT_CODEX_DISABLE_ASK_USER_DYNAMIC_TOOL === '1';
// xAI rejects Codex namespace dynamic tools in its Responses `tools[]` schema.
const CODEX_DYNAMIC_TOOL_UNSUPPORTED_PROVIDER_IDS = new Set(['xai']);

const ASK_USER_DYNAMIC_TOOL: DynamicToolSpec = {
  type: 'function',
  name: ASK_USER_DYNAMIC_TOOL_CANONICAL_NAME,
  description: [
    'Compatibility fallback for a question that must wait for the user when native request_user_input is unavailable in the current mode, or a free-form question that its schema cannot represent.',
    'Prefer native request_user_input when it supports the question in the current mode. Use native request_user_input_async when independent work can continue while waiting.',
    'Ask 1 to 3 short questions in a single call when those questions are independent; do not make several back-to-back calls for independent clarification questions.',
    'Use a later follow-up call only when the next question depends on the user answer to an earlier question.',
    'Do not use it for routine implementation details; choose a reasonable default.',
    'This tool does not replace authorization for destructive or external actions.',
    'Codex code-mode returns the awaited result as a JSON string shaped like {"question-id":{"answers":["Choice"]}}; it is not an MCP CallToolResult object.',
    'In functions.exec, use: const raw = await tools.cindy__ask_user_question({ questions: [...] }); const answers = JSON.parse(raw); text(JSON.stringify(answers));',
    'Do not read .content or .structuredContent from the result; expose the raw or parsed answer with text(...) before the exec cell ends.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['questions'],
    properties: {
      questions: {
        type: 'array',
        description: 'One to three short user-facing questions to ask together. Bundle independent choices into this array instead of calling the tool repeatedly.',
        minItems: 1,
        maxItems: MAX_REQUEST_USER_INPUT_QUESTIONS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['question'],
          properties: {
            id: { type: 'string', description: 'Stable answer key for this question.' },
            header: { type: 'string', description: 'Short label shown above the question.' },
            question: { type: 'string', description: 'Clear question text for the user.' },
            options: {
              type: 'array',
              description: 'Optional single-select answer choices. Omit when free-form input is needed.',
              maxItems: MAX_REQUEST_USER_INPUT_OPTIONS,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['label'],
                properties: {
                  label: { type: 'string', description: 'Short option label returned as the answer.' },
                  description: { type: 'string', description: 'Brief explanation of when this option is appropriate.' },
                },
              },
            },
            isOther: { type: 'boolean', description: 'Whether the user may provide a free-form answer outside the listed options.' },
          },
        },
      },
    },
  },
};

interface ActiveToolContext {
  type: 'mcpToolCall' | 'dynamicToolCall' | 'fileChange';
  arguments?: unknown;
  changes?: unknown;
  turnId?: string | null;
  server?: string | null;
  /**
   * Codex attaches the owning plugin id to mcpToolCall items. `null` means the
   * configured server is user-owned (including a user server shadowing a
   * plugin server); `undefined` means this app-server did not provide
   * provenance, so routing must fail closed.
   */
  pluginId?: string | null;
  namespace?: string | null;
  tool?: string | null;
}

function isAskUserDynamicTool(params: Pick<DynamicToolCallParams, 'namespace' | 'tool'>): boolean {
  if (params.namespace === null && params.tool === ASK_USER_DYNAMIC_TOOL_CANONICAL_NAME) {
    return true;
  }
  return (
    (params.namespace === ASK_USER_DYNAMIC_TOOL_NAMESPACE ||
      params.namespace === LEGACY_ASK_USER_DYNAMIC_TOOL_NAMESPACE) &&
    params.tool === ASK_USER_DYNAMIC_TOOL_NAME
  );
}

function shouldRegisterAskUserDynamicTool(opts: Pick<StartSessionOptions, 'model' | 'providerId'>): boolean {
  if (DISABLE_ASK_USER_DYNAMIC_TOOL_FALLBACK) return false;
  return supportsCodexDynamicTools(opts);
}

function supportsCodexDynamicTools(
  opts: Pick<StartSessionOptions, 'model' | 'providerId'>,
): boolean {
  const providerId = typeof opts.providerId === 'string' ? opts.providerId.trim() : '';
  if (CODEX_DYNAMIC_TOOL_UNSUPPORTED_PROVIDER_IDS.has(providerId)) return false;
  if (!providerId && opts.model.startsWith('xai/')) return false;
  return true;
}

interface PendingUserInputInteraction {
  interactionPromise: Promise<UserInputAnswersByPosition>;
  cancelledPromise: Promise<void>;
  cancel: () => void;
}

interface LiveAskUserRequest {
  requestId: string;
  turnId: string | null;
  questions: ToolRequestUserInputQuestion[];
  detached: boolean;
  continuationStarted: boolean;
  permissionPolicy: TurnPermissionPolicy | null;
  capabilitySelectionText: string;
  autoReviewIntent: AutoReviewUserIntent;
}

function normalizeServiceTier(serviceTier: ServiceTier | null | undefined): ServiceTier | null | undefined {
  return serviceTier === 'priority' ? 'fast' : serviceTier;
}

function fastModeFromServiceTier(serviceTier: ServiceTier | null | undefined): boolean | 'ultrafast' {
  return serviceTier === 'ultrafast' ? 'ultrafast' : normalizeServiceTier(serviceTier) === 'fast';
}

function readNativeRuntimeSelection(
  model: unknown, effort: unknown, serviceTier: unknown,
): AppliedRemoteRuntimeSelection | undefined {
  if (typeof model !== 'string' || !model) return;
  if (effort !== null && effort !== 'none' && !isStoredCodexEffort(effort)) return;
  if (serviceTier !== null && serviceTier !== 'default' && serviceTier !== 'fast'
    && serviceTier !== 'priority' && serviceTier !== 'flex' && serviceTier !== 'ultrafast') return;
  return { model, effort: effort === 'none' ? null : effort, fastMode: fastModeFromServiceTier(serviceTier) };
}

function skillDescription(skill: SkillMetadata): string | undefined {
  return (
    skill.interface?.shortDescription?.trim() ||
    skill.shortDescription?.trim() ||
    skill.description?.trim() ||
    undefined
  );
}

function isPaletteVisibleCodexSkill(skill: SkillMetadata): boolean {
  if (!skill.enabled || skill.scope === 'admin') return false;

  if (skill.scope === 'system') {
    const normalizedPath = skill.path.replace(/\\/g, '/').replace(/\/$/, '');
    return skill.name.toLowerCase() === 'skill-creator'
      && /\/skills\/\.system\/skill-creator(?:\/skill\.md)?$/i.test(normalizedPath);
  }

  // Codex plugins can contribute internal skills and currently report them as scope=user.
  // They remain available to Codex's own dispatch, but Cindy's slash palette should only
  // expose installed user/repo skills instead of every plugin implementation detail.
  const normalizedPath = skill.path.replace(/\\/g, '/');
  return !/\/plugins\/cache\/[^/]+\/[^/]+\/[^/]+\/skills\//i.test(normalizedPath);
}

function paletteVisibleCodexSkills(skills: readonly SkillMetadata[]): SkillMetadata[] {
  const visible = skills.filter(isPaletteVisibleCodexSkill);
  const installedNames = new Set(visible
    .filter((skill) => skill.scope !== 'system')
    .map((skill) => skill.name.toLowerCase()));
  return visible.filter((skill) => skill.scope !== 'system' || !installedNames.has(skill.name.toLowerCase()));
}

function selectInvocableCodexSkill(skills: readonly SkillMetadata[], name: string): SkillMetadata | undefined {
  const matching = skills.filter((skill) => skill.enabled && skill.name.toLowerCase() === name.toLowerCase());
  return matching.find((skill) => skill.scope !== 'system' && skill.scope !== 'admin')
    ?? matching[0];
}

function parseLeadingSlashToken(text: string): { name: string; rest: string } | null {
  const match = text.match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/);
  if (!match?.[1]) return null;
  return { name: match[1], rest: match[2] ?? '' };
}

function isExpectedTurnIdMismatchError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return code === -32600 && /expected active turn id\b[\s\S]*\bbut found\b/i.test(message);
}

/**
 * Match the app-server's canonical missing-rollout response. This alone does
 * not prove a thread was unused; indexed history also needs a metadata check.
 * Wrapped messages, other JSON-RPC codes, or populated data are not equivalent.
 */
export function isExactNoRolloutThreadResumeError(error: unknown, threadId: string): boolean {
  return isExactThreadLookupError(error,
    `codex app-server thread/resume error -32600: no rollout found for thread id ${threadId}`);
}

function isExactUnloadedThreadReadError(error: unknown, threadId: string): boolean {
  return isExactThreadLookupError(error,
    `codex app-server thread/read error -32600: thread not loaded: ${threadId}`);
}

/** A native refusal proves no writer was loaded, and the selected route is active. */
function isSavedModelProviderMismatch(error: unknown, selectedProvider: string | undefined): boolean {
  if (!selectedProvider || typeof error !== 'object' || error === null) return false;
  const { code, data, message } = error as { code?: unknown; data?: Record<string, unknown>; message?: unknown };
  if (data === undefined && typeof message === 'string') {
    const match = /^codex app-server thread\/resume error -32600: failed to load configuration: Cannot change this thread's model provider from `([\w.-]+)` to `([\w.-]+)` on resume\.$/.exec(message);
    return code === -32600 && match?.[2] === selectedProvider && match[1] !== selectedProvider;
  }
  return code === -32600 && data?.type === 'modelProviderMismatch'
    && data.currentModelProvider === selectedProvider
    && typeof data.modelProvider === 'string' && data.modelProvider.length > 0
    && data.modelProvider !== selectedProvider;
}

function isExactArchivedThreadResumeError(error: unknown, threadId: string): boolean {
  return isExactThreadLookupError(error,
    `codex app-server thread/resume error -32600: session ${threadId} is archived. Run \`codex unarchive ${threadId}\` to unarchive it first.`);
}

function isExactThreadLookupError(error: unknown, message: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; data?: unknown; message?: unknown };
  return candidate.code === -32600 && Object.hasOwn(error, 'data') && candidate.data === undefined
    && candidate.message === message;
}

// 插话 (steer) 时 turn/steer RPC 的 ack 有界等待上限。AppServerClient.request
// 本身没有超时, app-server 卡死时裸 await 会永久挂起 → coordinator steering marker
// 永久残留 → 后续插话点击被静默吞掉。正常情况下 ack 是毫秒级, 10s 足够宽裕。
const STEER_ACK_TIMEOUT_MS = 10_000;

// 权限收紧 fail-safe 的 turn/interrupt RPC ack 有界等待上限。没有超时的话,
// app-server / 连接无响应时该 RPC 永久悬挂 —— 既不走重试、也不透出失败提示,
// 免审 turn 将无声继续跑 (review #969 第六轮 Greptile P1)。取值与 steer 同款 10s。
const TIGHTEN_INTERRUPT_ACK_TIMEOUT_MS = 10_000;

// Permission profile refresh / replacement runs before turn/start and therefore
// sits on the message acceptance path. Keep its app-server acknowledgement
// bounded so a live-but-unresponsive daemon cannot freeze the queued message or
// ignore Stop.
const PROFILE_LIFECYCLE_ACK_TIMEOUT_MS = 10_000;
// 生命周期请求内层 host.request 在接受期限之外保留的晚到响应窗口(#5772 review): 外层
// requestProfileLifecycle 到点按「did not acknowledge」收口, 但请求可能已在服务端执行
// (thread/start 可能已建出新线程)。内层必须严格晚于外层收口, 晚到响应才能到达 resolveOnce
// 的迟到分支跑 onLateResolve 清理(退订脱线线程 / 退役不确定的 host); 两层同上限会让
// AppServerClient 到点删除 pending、丢弃晚到响应, 清理永远不会执行。窗口到点后由
// AppServerClient 显式删除 pending, 作为超时响应的显式清理。
const PROFILE_LIFECYCLE_LATE_RESPONSE_GRACE_MS = 5 * 60_000;

// The Browser fallback route is resolved before thread/start, so the app-server
// can only answer its readiness query against the global MCP inventory. Keep
// that pre-thread probe bounded: a slow unrelated MCP server must not stretch
// Codex session creation to the companion's full startup timeout (which may be
// as high as 120 seconds). Once a concrete thread exists, callers can use the
// thread-scoped status API instead of this pre-thread path.
const CODEX_BROWSER_USE_READINESS_PROBE_TIMEOUT_MS = 2_000;
// A single short miss can race the MCP child process finishing its cold start.
// Retry once before freezing the thread's capability routing, while keeping a
// genuinely unavailable companion bounded to two short probes.
const CODEX_BROWSER_USE_READINESS_PROBE_ATTEMPTS = 2;

// thread/start / thread/resume / turn/start 的 RPC 上限。AppServerClient.request
// 默认无超时 — 远端 daemon 失联 (SSH 隧道半开 / daemon 挂起但 socket 未断) 时
// 裸 await 永久挂起, session 永远停在 generating (issue #677 同类断链面)。
// 60s 足够覆盖慢 SSH 链路 + daemon 冷启动, 超时后走既有的「启动失败」收口
// (terminal error + Done status)。注意: 超时只代表**我们不再等**, server 侧
// 可能实际已建 thread/turn — 迟到事件按 stale turn 丢弃, 不影响 UI 复位。
const CRITICAL_THREAD_RPC_TIMEOUT_MS = 60_000;
/** Idle reclamation probe; a slow or failed answer keeps the runtime. */
const BACKGROUND_TERMINALS_PROBE_TIMEOUT_MS = 10_000;
// 设备托管会话(项目在另一台电脑)的上述 RPC 在任务隧道还有往来时顺延(#5764): 线程启动经设备
// 互联逐个读项目说明与 Skill, 实测约 35 轮串行往返, 慢链路下合法地超过 60s。隧道连续 30s 没有
// 往来、或从发出起等满 5 分钟, 仍按超时收口(错误里带链路计数)。
const HOSTED_THREAD_RPC_IDLE_MS = 30_000;
const HOSTED_THREAD_RPC_MAX_MS = 5 * 60_000;
// 设备托管：执行环境已断开时，下一轮开始前查询它状态的上限(只在隧道上已没有执行环境连接时查)。
const HOSTED_ENVIRONMENT_STATUS_TIMEOUT_MS = 10_000;

/**
 * upstream-response-idle watchdog 阈值 — codex 侧对齐 claude-code 的同名机制
 * (claude-code/index.ts parseIdleTimeoutMs)。默认 30min, env
 * `XDT_CODEX_IDLE_TIMEOUT_MS` (ms) 覆盖, 设 0 关闭。
 *
 * 背景: codex 此前只有 willRetry 风暴的终局升级 (retry-escalation.ts) —— 那只覆盖
 * "daemon 在不停重试并如实上报"的情形。daemon **静默**卡死 (后端连接半开、内部
 * 死锁、app-server 不再投递任何通知) 时没有任何兜底, turn 在 UI 上永远转圈。
 *
 * 计时语义与 claude 侧一致: 只在"客户端把 ball 交给上游、等上游回话"期间计时。
 *  - 有未完成的工具类 item (命令执行 / MCP / 动态工具 / web 搜索 / 图像生成) →
 *    停表: 工具执行由 daemon 侧承担, 长 build / 拉大表 / 等审批不该被误杀。
 *  - 投递给上层的**产品进展**事件 (reasoning / text delta / tool item) → 重置。
 *    status / account_usage / 非终态 error / turn_diff 不算（见 isTurnWatchdogLivenessEvent）。
 * 触发后走 turn/interrupt (与用户手动 Stop 同路径, 不销毁 thread), 并推一条终态
 * error, reason 与 claude 侧共用 'upstream_response_idle_timeout'。
 */
const CODEX_UPSTREAM_IDLE_TIMEOUT_DEFAULT_MS = 30 * 60_000;

/** upstream-idle 看门狗的计时分片长度(见 armUpstreamIdleSlice)。 */
const CODEX_UPSTREAM_IDLE_SLICE_MS = 60_000;

/** 分片实际耗时超出片长这么多 → 判为进程被系统挂起过,该片不计入额度。 */
const CODEX_UPSTREAM_IDLE_SUSPEND_GAP_MS = 30_000;

/**
 * Codex app-server `Reconnecting... N/M` 的总等待上限。复用 retry-escalation
 * 的 120s 语义，避免有限重连提示在最后一档之后静默卡住；这是整个重连序列的
 * deadline，不会因为后续的 `2/5`、`3/5` 提示重新计时。
 */
const CODEX_RECONNECT_STALL_TIMEOUT_MS = RETRY_ESCALATION_MAX_ELAPSED_MS;

/**
 * 新版 Codex (0.166+) 会把 `Selected model is at capacity` 纳入内部 `responses_retry`
 * 并给 300s+ 退避（且 1/5 不推 error 通知、2/5 只发裸 `Reconnecting... 2/5`）。
 * 代理层或通知确认容量过载时收紧重连等待上限到 30s，与 overload-error.ts 的客户端
 * 容量重试窗口保持一致：短抖动仍可自愈，持续容量故障不再静默干等 6–8 分钟。
 */
const CODEX_CAPACITY_STALL_TIMEOUT_MS = 30_000;
/** 上游明确给出超过 120s 看门狗的退避时，仅留短宽限让非重试路径收口后立即转 upstream-overload。 */
const CODEX_CAPACITY_LONG_BACKOFF_GRACE_MS = 1_500;
const CODEX_CAPACITY_ERROR_MESSAGE = 'Selected model is at capacity. Please try a different model.';

/**
 * WebSocket 重试用尽后 Codex 改走 HTTPS 时推的 `warning`。之后要先上传完整历史才有事件,
 * 慢网下可达数分钟,不再属于重连序列:清掉重连 deadline,由 Codex 自身 HTTP 超时与
 * upstream-idle 看门狗兜底。
 */
const CODEX_HTTPS_FALLBACK_WARNING_PREFIX = 'Falling back from WebSockets to HTTPS transport';

/** 只含空白、格式字符或控制字符的 text delta 不算重连已经恢复。 */
const CODEX_INVISIBLE_TEXT_PATTERN = /[\s\p{Cf}\p{Cc}]/gu;

function hasVisibleCodexText(text: unknown): boolean {
  return typeof text === 'string' && text.replace(CODEX_INVISIBLE_TEXT_PATTERN, '').length > 0;
}

function parseCodexIdleTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw === '') return CODEX_UPSTREAM_IDLE_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return CODEX_UPSTREAM_IDLE_TIMEOUT_DEFAULT_MS;
  return Math.floor(n);
}

/**
 * "球不在上游"的 item 类型白名单:这些 item 在 started → completed 之间由 daemon
 * 侧执行(或在等用户审批),期间上游不欠我们回话,idle watchdog 必须停表。
 * 与 translator 的 item 分派保持同一词表(codex/translator.ts)。
 */
const CODEX_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  'commandExecution',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageGeneration',
  'imageView',
  'fileChange',
]);

/**
 * Codex 权限档的严格度序（数值越大越严）。Codex 只支持 ask / auto /
 * bypassPermissions 三档，其余取值走 clamp 后不会到这里；未知值按最严处理，
 * 让比较偏向「需要中断」而不是放行。
 *
 * 用途：判断过载重投持的**冻结**策略是否比当前选择的档更宽。只比较最近一次
 * 模式转换会漏掉 Full access → Ask → Auto 这类中间态。
 */
function codexPermissionStrictnessRank(mode: PermissionMode): number {
  switch (mode) {
    case 'bypassPermissions':
      return 0;
    case 'auto':
      return 1;
    case 'ask':
      return 2;
    default:
      return 2;
  }
}

// 计划批准后自动发起实施 turn 的固定输入 — 与官方 TUI 逐字一致
// (codex-rs/tui/src/chatwidget/plan_implementation.rs 的
// PLAN_IMPLEMENTATION_CODING_MESSAGE), 模型对这句有训练分布上的既有理解。
const PLAN_IMPLEMENTATION_MESSAGE = 'Implement the plan.';
const CODEX_INHERITED_CAPABILITY_SELECTION = Symbol('codexInheritedCapabilitySelection');
// 计划实施/修订 turn 的**审查意图**:这些 turn 的 message 是固定内部串('Implement the plan.'),
// 直接拿它当 review intent 会让灰区 reviewer 完全看不到用户原始请求与获批计划(codex 报)。
const CODEX_AUTO_REVIEW_INTENT = Symbol('codexAutoReviewIntent');
const CODEX_YIELD_CONTINUATION = Symbol('codexYieldContinuation');
const CODEX_INTERNAL_CONTINUATION = Symbol('codexInternalContinuation');
const CODEX_INTERACTION_CONTINUATION = Symbol('codexInteractionContinuation');
const YIELD_CONTINUATION_MAX_ATTEMPTS = 2;
type CodexInternalSendOptions = SendOptions & {
  [CODEX_INHERITED_CAPABILITY_SELECTION]?: string;
  [CODEX_AUTO_REVIEW_INTENT]?: AutoReviewUserIntent;
  [CODEX_YIELD_CONTINUATION]?: number;
  [CODEX_INTERNAL_CONTINUATION]?: true;
  [CODEX_INTERACTION_CONTINUATION]?: true;
};
type InteractionContinuationClaim = {
  id: number;
  state: 'awaiting' | 'active' | 'cancelled';
  settled: boolean;
  pendingBoundaryEvents: number;
  turnIds: Set<string>;
  requestIds: Set<string>;
  pendingSends: number;
  sendTail: Promise<void>;
  abort: AbortController;
};
type YieldContinuationClaim = {
  id: number;
  state: 'awaiting' | 'active' | 'cancelled';
  cells: YieldedExecCell[];
  settledCellIds: Set<string>;
  pendingBoundaryEvents: number;
  settled: boolean;
  retryCount: number;
  originTurnId: string;
  continuationTurnId: string | null;
  permissionPolicy: TurnPermissionPolicy | null;
  capabilitySelectionText: string;
  autoReviewIntent: AutoReviewUserIntent;
  deferredPlanText: string | null;
  deferredPlanTurnId: string | null;
  deferredPlanCapabilitySelectionText: string;
};
const SYSTEM_PLAN_REVIEW_DISMISSAL_REASONS = new Set([
  'no_listener_attached',
  'no_interaction_resolver',
  'interaction_resolver_error',
  'user_rejected',
]);

// ── 能力声明 (Phase 3 全开) ──────────────────────────────────────────────────

// 模型清单 SSoT 已迁至目录 packages/model-providers/catalog/providers.json。
// availableModels 起始为空,由 host 从 BUNDLED_CATALOG 派生后经 capabilityAdditions 注入
// (见 apps/desktop/src/main/maker-host/catalog-to-descriptors.ts)。

const CODEX_EFFORTS: EffortDescriptor[] = [
  { id: 'low', displayName: 'Low', description: 'Fast responses with minimal reasoning' },
  { id: 'medium', displayName: 'Medium', description: 'Balanced reasoning depth' },
  { id: 'high', displayName: 'High', description: 'Deeper reasoning for harder tasks' },
  { id: 'xhigh', displayName: 'Extra High', description: 'Extended reasoning budget' },
  // max/ultra 仅部分模型支持(如 GPT-5.6 Sol);实际是否可选由该模型目录 efforts 决定,
  // 这里只提供 agent 级档名/描述兜底(桌面 i18n effortLevels.* 优先)。
  { id: 'max', displayName: 'Maximum', description: 'Very high reasoning budget (model-dependent)' },
  { id: 'ultra', displayName: 'Ultra', description: 'Maximum reasoning budget (model-dependent)' },
];

const CODEX_PERMISSION_MODES: PermissionModeDescriptor[] = [
  { id: 'ask', displayName: 'Default permissions', description: '工作区内可读写,需要更多权限时询问' },
  { id: 'auto', displayName: 'Auto', description: '工作区沙箱内自动执行,越界操作交给自动审查器;高风险操作可能拒绝或询问' },
  { id: 'bypassPermissions', displayName: 'Full access', description: '可改任意文件、跑联网命令,免询问;风险高' },
];

const CAPABILITIES: Capabilities = {
  // Phase 3: turn/start 透传 model 即可 — server 接受 per-turn override
  switchModel: { supported: true },
  availableModels: [],
  hasFastMode: true,
  effort: { supported: true },
  effortLevels: CODEX_EFFORTS,
  reasoningDisplay: ['off', 'summarized'],
  permissionModes: CODEX_PERMISSION_MODES,
  setPermissionModeMidSession: { supported: true },
  turnPermissionPolicy: {
    supported: { supported: true },
    // Full access can mutate workspace files without a host approval callback.
    unsupportedPermissionModes: ['bypassPermissions'],
  },
  // 计划模式一级开关: app-server experimental collaborationMode ({ mode:'plan' }) +
  // plan item 捕获 → plan_review 审批 → 批准后自动发起实施 turn (对齐官方 TUI 流程)。
  planMode: { supported: true },
  multimodal: {
    text: { supported: true },
    image: { supported: true },
    file: { supported: true },
  },
  // Phase 3: thread/fork 已实现 (uuidMap 空, Codex 没有 message uuid 概念但不影响 fork 本身)
  fork: { supported: true },
  // Codex app-server 支持 thread/rollback 裁剪对话 turn；它不做文件回滚。
  // 产品的“代码 + 对话”回退由 Git rollback 负责代码部分，再调用此能力裁剪对话。
  rewind: { supported: true },
  abort: { supported: true },
  manualCompact: { supported: true },
  sameTurnSteer: { supported: true },
  memory: {
    supported: { supported: true },
    displayName: '记忆 (实验性)',
    description: '从对话中生成新记忆并在后续对话中召回 (Codex Feature::MemoryTool, 默认关)',
    stage: 'experimental',
    defaultEnabled: false,
    resettable: true,
    // experimentalFeature/enablement/set 是 in-memory 进程级覆盖, server 自动 reload_user_config
    // 通知所有 live thread, 真正立即生效
    setEnabledMidSession: { supported: true },
  },
  // Codex app-server 0.144.6+ 支持 runtimeWorkspaceRoots + named permission
  // profiles；每 turn 覆盖 roots，因此会话中途增删可在下一 turn 生效。
  extraDirs: { supported: true },
  writableDirs: { supported: true },
};

// ── UserMessage → app-server UserInput[] ─────────────────────────────────────

function stripFileUrl(raw: string): string {
  return raw.startsWith('file://') ? raw.slice('file://'.length) : raw;
}

function basenameForMention(rawPath: string): string {
  const pathWithoutScheme = stripFileUrl(rawPath);
  // CodeQL flags regex-based separator trimming on user-controlled paths as a
  // potential slow-regex sink. Path mention labels only need simple separator
  // handling, so keep this branch deterministic and allocation-light.
  let end = pathWithoutScheme.length;
  while (end > 0 && isPathSeparator(pathWithoutScheme.charCodeAt(end - 1))) {
    end -= 1;
  }
  const trimmed = pathWithoutScheme.slice(0, end);
  const lastPosixSlash = trimmed.lastIndexOf('/');
  const lastWinSlash = trimmed.lastIndexOf('\\');
  const lastSlash = Math.max(lastPosixSlash, lastWinSlash);
  return (lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed) || trimmed || 'file';
}

function isPathSeparator(code: number): boolean {
  return code === 47 || code === 92; // '/' or '\'
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWindowsPath(rawPath: string): boolean {
  return (
    (
      rawPath.length >= 3 &&
      isAsciiLetter(rawPath.charCodeAt(0)) &&
      rawPath.charCodeAt(1) === 58 &&
      isPathSeparator(rawPath.charCodeAt(2))
    ) ||
    rawPath.startsWith('\\\\')
  );
}

function resolveMentionPath(rawPath: string, workingDir?: string): string {
  const stripped = stripFileUrl(rawPath);
  if (!workingDir) return stripped;
  if (isWindowsPath(stripped) || path.posix.isAbsolute(stripped)) return stripped;
  if (isWindowsPath(workingDir)) return path.win32.resolve(workingDir, stripped);
  if (path.posix.isAbsolute(workingDir)) return path.posix.resolve(workingDir, stripped);
  return path.resolve(workingDir, stripped);
}

function isToolMentionPath(mentionPath: string): boolean {
  return mentionPath.startsWith('app://') || mentionPath.startsWith('plugin://');
}

interface ReferencedPath {
  kind: 'file' | 'dir';
  label: string;
  path: string;
}

const FILES_MENTIONED_HEADER = '# Files mentioned by the user:';
const DIRECTORIES_MENTIONED_HEADER = '# Directories mentioned by the user:';
const USER_REQUEST_HEADER = '## My request for Codex:';

function referencedPathForBlock(
  rawPath: string,
  workingDir: string | undefined,
  kind: 'file' | 'dir' | 'agent' | undefined,
): ReferencedPath {
  const resolved = resolveMentionPath(rawPath, workingDir);
  return {
    kind: kind === 'dir' ? 'dir' : 'file',
    label: basenameForMention(resolved),
    path: resolved,
  };
}

function appendReferencedPathSection(lines: string[], header: string, refs: ReferencedPath[]): void {
  if (refs.length === 0) return;
  if (lines.length > 0) lines.push('');
  lines.push(header, '');
  for (const ref of refs) {
    lines.push(`## ${ref.label}: ${ref.path}`, '');
  }
  lines.pop();
}

function formatReferencedPathsForCodex(refs: ReferencedPath[], requestText: string): string {
  const lines: string[] = [];
  appendReferencedPathSection(lines, FILES_MENTIONED_HEADER, refs.filter((ref) => ref.kind === 'file'));
  appendReferencedPathSection(lines, DIRECTORIES_MENTIONED_HEADER, refs.filter((ref) => ref.kind === 'dir'));

  if (requestText.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(USER_REQUEST_HEADER, requestText);
  }

  return lines.join('\n');
}

function userMessageText(content: UserMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block): block is Extract<(typeof content)[number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 把 UserMessage content 转成 codex app-server 的 UserInput 数组。
 *
 * Async 而非 sync —— LocalImage 的 path 会先经过 image-resizer 透明替换为缩好的
 * 缓存副本路径(命中走缓存近乎 0ms, miss 后台 sharp 处理 ~200-500ms), codex
 * Rust 端读到的就是缩好的文件, 显著节省 vision token。
 *
 * 远程 http(s):// 图片不动 (resizer 不抓远程图)。失败安全降级回原 path。
 */
export async function toAppServerInput(
  content: UserMessage['content'],
  workingDir?: string,
): Promise<UserInput[]> {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }

  const resizer = getDefaultImageResizer();
  // 同 turn 多张本地图并发缩, semaphore 在 resizer 内部控并发上限
  const localImageJobs = new Map<number, Promise<string>>();
  content.forEach((block, idx) => {
    if (block.type !== 'image') return;
    const raw = block.path;
    if (raw.startsWith('http://') || raw.startsWith('https://')) return;
    localImageJobs.set(idx, resizer.process(stripFileUrl(raw)));
  });
  const resizedPaths = new Map<number, string>();
  for (const [idx, p] of localImageJobs) {
    resizedPaths.set(idx, await p);
  }

  type PlannedInput = UserInput | { type: 'referencedPathsPreamble' } | { type: 'requestText'; text: string };
  const inputs: UserInput[] = [];
  const plannedInputs: PlannedInput[] = [];
  const referencedPaths: ReferencedPath[] = [];
  const requestTexts: string[] = [];
  let preambleInserted = false;

  const insertPreambleOnce = (): void => {
    if (preambleInserted) return;
    plannedInputs.push({ type: 'referencedPathsPreamble' });
    preambleInserted = true;
  };

  content.forEach((block, idx) => {
    if (block.type === 'text') {
      requestTexts.push(block.text);
      insertPreambleOnce();
      plannedInputs.push({ type: 'requestText', text: block.text });
    } else if (block.type === 'image') {
      // 协议两个变体 (v2.rs UserInput):
      //   - Image { url: string }       — 远程 http(s):// URL, server fetch
      //   - LocalImage { path: string } — 本地绝对路径, server 自己读 (path 不带 file:// 前缀!)
      // 桌面端附件 99% 是本地图, 走 LocalImage; 只在 path 是 http(s):// 时走 Image。
      const raw = block.path;
      if (raw.startsWith('http://') || raw.startsWith('https://')) {
        plannedInputs.push({ type: 'image', url: raw });
      } else {
        // 去掉可能带的 file:// 前缀, server 期望裸路径 (PathBuf)。
        // 优先用 resizer 缩好的副本, miss 时降级回原 path。
        const finalPath = resizedPaths.get(idx) ?? stripFileUrl(raw);
        plannedInputs.push({ type: 'localImage', path: finalPath });
      }
    } else if (block.type === 'file') {
      referencedPaths.push(referencedPathForBlock(block.path, workingDir, 'file'));
      insertPreambleOnce();
    } else if (block.type === 'mention') {
      if (!block.kind && isToolMentionPath(block.path)) {
        plannedInputs.push({ type: 'mention', name: block.name || basenameForMention(block.path), path: block.path });
      } else {
        referencedPaths.push(referencedPathForBlock(block.path, workingDir, block.kind));
        insertPreambleOnce();
      }
    }
  });
  if (referencedPaths.length > 0) {
    const preamble = formatReferencedPathsForCodex(referencedPaths, requestTexts.join('\n'));
    for (const item of plannedInputs) {
      if (item.type === 'referencedPathsPreamble') {
        inputs.push({ type: 'text', text: preamble });
      } else if (item.type === 'requestText') {
        // Text is already folded into the Desktop-style request section.
      } else {
        inputs.push(item);
      }
    }
  } else {
    for (const item of plannedInputs) {
      if (item.type === 'referencedPathsPreamble') {
        // No path references: keep the previous per-block text behavior below.
      } else if (item.type === 'requestText') {
        inputs.push({ type: 'text', text: item.text });
      } else {
        inputs.push(item);
      }
    }
  }
  const managedImageReferences = formatManagedImageReferences(content);
  if (managedImageReferences) inputs.push({ type: 'text', text: managedImageReferences });
  if (inputs.length === 0) inputs.push({ type: 'text', text: '' });
  return inputs;
}

interface ParsedTurnDiffHunk {
  raw: string;
  section: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
  oldLines: string[];
  newLines: string[];
}

type CanonicalTurnDiffHunk = ParsedTurnDiffHunk;

interface ComposedTurnDiffBlock {
  block: string;
  complete: boolean;
}

const MAX_TURN_DIFF_COMPOSE_LINES = 20_000;
const MAX_TURN_DIFF_COMPOSE_HUNKS = 512;
const TURN_DIFF_COMPOSE_TIMEOUT_MS = 50;

function parseTurnDiffHunk(raw: string): ParsedTurnDiffHunk | null {
  const normalized = raw.replace(/\n+$/, '');
  const lineBreak = normalized.indexOf('\n');
  const header = lineBreak >= 0 ? normalized.slice(0, lineBreak) : normalized;
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(header);
  if (!match) return null;
  const lines = lineBreak >= 0 ? normalized.slice(lineBreak + 1).split('\n') : [];
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const line of lines) {
    if (line === '\\ No newline at end of file') continue;
    if (line.startsWith('\\')) return null;
    const prefix = line[0];
    const content = line.slice(1);
    if (prefix === ' ' || prefix === '-') oldLines.push(content);
    if (prefix === ' ' || prefix === '+') newLines.push(content);
    if (prefix !== ' ' && prefix !== '-' && prefix !== '+') return null;
  }
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  if (oldLines.length !== oldCount || newLines.length !== newCount) return null;
  return {
    raw: normalized,
    section: match[5] ?? '',
    oldStart: Number(match[1]),
    oldCount,
    newStart: Number(match[3]),
    newCount,
    lines,
    oldLines,
    newLines,
  };
}

function formatTurnDiffRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`;
}

function serializeTurnDiffHunk(hunk: CanonicalTurnDiffHunk): string {
  const header = `@@ -${formatTurnDiffRange(hunk.oldStart, hunk.oldCount)} +${formatTurnDiffRange(hunk.newStart, hunk.newCount)} @@${hunk.section}`;
  return hunk.lines.length > 0 ? `${header}\n${hunk.lines.join('\n')}` : header;
}

function turnDiffHunksOverlap(
  hunk: CanonicalTurnDiffHunk,
  start: number,
  count: number,
): boolean {
  const hunkEnd = hunk.newStart + hunk.newCount;
  const incomingEnd = start + count;
  if (count === 0) return start >= hunk.newStart && start <= hunkEnd;
  if (hunk.newCount === 0) return hunk.newStart >= start && hunk.newStart <= incomingEnd;
  return Math.max(hunk.newStart, start) < Math.min(hunkEnd, incomingEnd);
}

function mapCurrentTurnDiffPositionToBase(
  position: number,
  hunks: readonly CanonicalTurnDiffHunk[],
): number {
  let delta = 0;
  for (const hunk of hunks) {
    if (hunk.newStart + hunk.newCount <= position) {
      delta += hunk.newCount - hunk.oldCount;
    }
  }
  return position - delta;
}

function createCanonicalTurnDiffHunks(
  oldLines: string[],
  newLines: string[],
  oldStart: number,
  newStart: number,
): CanonicalTurnDiffHunk[] | null {
  if (oldLines.length + newLines.length > MAX_TURN_DIFF_COMPOSE_LINES) return null;
  const patch = structuredPatch(
    'a',
    'b',
    oldLines.length > 0 ? `${oldLines.join('\n')}\n` : '',
    newLines.length > 0 ? `${newLines.join('\n')}\n` : '',
    '',
    '',
    { context: 3, timeout: TURN_DIFF_COMPOSE_TIMEOUT_MS },
  );
  if (!patch) return null;
  return patch.hunks.map((hunk) => {
    const lines = [...hunk.lines];
    const oldSide: string[] = [];
    const newSide: string[] = [];
    for (const line of lines) {
      const content = line.slice(1);
      if (line[0] === ' ' || line[0] === '-') oldSide.push(content);
      if (line[0] === ' ' || line[0] === '+') newSide.push(content);
    }
    const canonical: CanonicalTurnDiffHunk = {
      raw: '',
      section: '',
      oldStart: oldStart + hunk.oldStart - (hunk.oldLines === 0 ? 2 : 1),
      oldCount: hunk.oldLines,
      newStart: newStart + hunk.newStart - (hunk.newLines === 0 ? 2 : 1),
      newCount: hunk.newLines,
      lines,
      oldLines: oldSide,
      newLines: newSide,
    };
    canonical.raw = serializeTurnDiffHunk(canonical);
    return canonical;
  });
}

function applyTurnDiffHunk(
  current: CanonicalTurnDiffHunk[],
  incoming: ParsedTurnDiffHunk,
  applyStart: number,
): boolean {
  const overlapping = current.filter((hunk) =>
    turnDiffHunksOverlap(hunk, applyStart, incoming.oldCount));
  const delta = incoming.newCount - incoming.oldCount;
  if (overlapping.length === 0) {
    const mappedOldStart = mapCurrentTurnDiffPositionToBase(applyStart, current);
    for (const hunk of current) {
      if (hunk.newStart >= applyStart + incoming.oldCount) hunk.newStart += delta;
    }
    current.push({
      ...incoming,
      oldStart: incoming.oldCount === 0 ? mappedOldStart - 1 : mappedOldStart,
      newStart: incoming.newCount === 0 ? applyStart - 1 : applyStart,
    });
    return current.length <= MAX_TURN_DIFF_COMPOSE_HUNKS;
  }

  overlapping.sort((a, b) => a.newStart - b.newStart);
  const overlappingSet = new Set(overlapping);
  const regionStart = Math.min(applyStart, overlapping[0]!.newStart);
  const regionEnd = Math.max(
    applyStart + incoming.oldCount,
    ...overlapping.map((hunk) => hunk.newStart + hunk.newCount),
  );
  const regionLength = regionEnd - regionStart;
  if (regionLength > MAX_TURN_DIFF_COMPOSE_LINES) return false;
  const currentRegion: Array<string | undefined> = new Array(regionLength);
  const placeLines = (start: number, lines: readonly string[]): boolean => {
    const offset = start - regionStart;
    for (let index = 0; index < lines.length; index += 1) {
      const position = offset + index;
      if (position < 0 || position >= currentRegion.length) return false;
      const existing = currentRegion[position];
      if (existing !== undefined && existing !== lines[index]) return false;
      currentRegion[position] = lines[index];
    }
    return true;
  };
  for (const hunk of overlapping) {
    if (!placeLines(hunk.newStart, hunk.newLines)) return false;
  }
  if (!placeLines(applyStart, incoming.oldLines)) return false;
  if (currentRegion.some((line) => line === undefined)) return false;
  const knownCurrentRegion = currentRegion as string[];

  const baseRegion: string[] = [];
  let cursor = regionStart;
  for (const hunk of overlapping) {
    const gapEnd = hunk.newStart - regionStart;
    baseRegion.push(...knownCurrentRegion.slice(cursor - regionStart, gapEnd));
    baseRegion.push(...hunk.oldLines);
    cursor = hunk.newStart + hunk.newCount;
  }
  baseRegion.push(...knownCurrentRegion.slice(cursor - regionStart));

  const replacementOffset = applyStart - regionStart;
  const finalRegion = [
    ...knownCurrentRegion.slice(0, replacementOffset),
    ...incoming.newLines,
    ...knownCurrentRegion.slice(replacementOffset + incoming.oldCount),
  ];
  const oldStart = mapCurrentTurnDiffPositionToBase(
    regionStart,
    current.filter((hunk) => !overlappingSet.has(hunk)),
  );
  const composed = createCanonicalTurnDiffHunks(baseRegion, finalRegion, oldStart, regionStart);
  if (!composed) return false;

  const remaining = current.filter((hunk) => !overlappingSet.has(hunk));
  for (const hunk of remaining) {
    if (hunk.newStart >= regionEnd) hunk.newStart += delta;
  }
  current.splice(0, current.length, ...remaining, ...composed);
  return current.length <= MAX_TURN_DIFF_COMPOSE_HUNKS;
}

function composeTurnDiffBlocks(
  blocks: string[],
  splitBlock: (block: string) => { header: string; hunks: string[] },
): ComposedTurnDiffBlock {
  const parsedBlocks = blocks.map(splitBlock);
  const rawHunks = parsedBlocks.flatMap((block) => block.hunks);
  if (
    rawHunks.length > MAX_TURN_DIFF_COMPOSE_HUNKS
    || rawHunks.reduce((sum, hunk) => sum + hunk.split('\n').length - 1, 0)
      > MAX_TURN_DIFF_COMPOSE_LINES
  ) return { block: '', complete: false };
  const stripIndexLine = (header: string): string => header
    .split('\n')
    .filter((line) => !line.startsWith('index '))
    .join('\n');
  const header = stripIndexLine(parsedBlocks[0]?.header ?? '');
  if (
    !header
    || parsedBlocks.some((block) =>
      stripIndexLine(block.header) !== header || block.hunks.length === 0)
  ) return { block: '', complete: false };
  const firstHunks = parsedBlocks[0]!.hunks.map(parseTurnDiffHunk);
  if (firstHunks.some((hunk) => hunk === null)) return { block: '', complete: false };
  const canonical = firstHunks as CanonicalTurnDiffHunk[];
  const seenHunks = new Set(canonical.map((hunk) => hunk.raw));
  for (const block of parsedBlocks.slice(1)) {
    let blockDelta = 0;
    for (const rawHunk of block.hunks) {
      const incoming = parseTurnDiffHunk(rawHunk);
      if (incoming && seenHunks.has(incoming.raw)) {
        blockDelta += incoming.newCount - incoming.oldCount;
        continue;
      }
      const applyStart = incoming
        ? incoming.oldStart + blockDelta + (incoming.oldCount === 0 ? 1 : 0)
        : 0;
      if (!incoming || !applyTurnDiffHunk(canonical, incoming, applyStart)) {
        return { block: '', complete: false };
      }
      seenHunks.add(incoming.raw);
      blockDelta += incoming.newCount - incoming.oldCount;
    }
  }
  const body = canonical
    .sort((a, b) => a.oldStart - b.oldStart || a.newStart - b.newStart)
    .map(serializeTurnDiffHunk)
    .join('\n');
  return { block: `${header}${body ? `\n${body}` : ''}\n`, complete: true };
}

// ── Agent 实现 ────────────────────────────────────────────────────────────────

const isLikelyValidThreadId = (id: string | undefined): id is string =>
  typeof id === 'string' && id.length > 0 && !id.startsWith('<') && /^[0-9a-fA-F-]+$/.test(id);

export interface CodexUsageSegmentCounts extends Pick<UsageSegment, 'requestBoundaryUnknown'> {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  reasoningTokens: number;
}

function nonNegUsageCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function cloneCodexUsageBreakdown(breakdown: TokenUsageBreakdown): TokenUsageBreakdown {
  return {
    totalTokens: nonNegUsageCount(breakdown.totalTokens),
    inputTokens: nonNegUsageCount(breakdown.inputTokens),
    cachedInputTokens: nonNegUsageCount(breakdown.cachedInputTokens),
    ...(breakdown.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: nonNegUsageCount(breakdown.cacheWriteInputTokens) }
      : {}),
    outputTokens: nonNegUsageCount(breakdown.outputTokens),
    reasoningOutputTokens: nonNegUsageCount(breakdown.reasoningOutputTokens),
  };
}

/**
 * Reconcile a Codex `thread/tokenUsage/updated` frame (`total` + `last`) against
 * the thread's monotonic cumulative cursor.
 *
 * - On the first frame (`previous === undefined`), `total` may include inherited
 *   history from `thread/resume` or `thread/fork`, so only `last` is billed and
 *   `total` anchors the cursor.
 * - On subsequent frames, compute component-wise deltas from `previous` to `total`:
 *   - Normal single-step (`delta === last`): emit `[last]` to preserve exact
 *     per-request boundaries for long-context pricing.
 *   - Dropped/out-of-order intermediate frame (`delta > last`): emit `[gap, last]`
 *     with an unknown request boundary on the gap; only `last` updates the context gauge.
 *   - Duplicate/stale frame (`delta === 0` and `totalTokens <= previous.totalTokens`):
 *     ignore without double-counting.
 */
export function reconcileCodexUsageBreakdown(
  previous: TokenUsageBreakdown | undefined,
  cumulativeTotal: TokenUsageBreakdown,
  last: TokenUsageBreakdown | undefined,
): { segments: CodexUsageSegmentCounts[]; nextCursor: TokenUsageBreakdown | null } {
  const lastInputTotal = nonNegUsageCount(last?.inputTokens);
  const lastCached = nonNegUsageCount(last?.cachedInputTokens);
  const lastCacheWrite = nonNegUsageCount(last?.cacheWriteInputTokens);
  const lastUncached = Math.max(0, lastInputTotal - lastCached - lastCacheWrite);
  const lastOutput = nonNegUsageCount(last?.outputTokens);
  const lastReasoning = nonNegUsageCount(last?.reasoningOutputTokens);
  const hasBillableLast =
    lastInputTotal > 0 ||
    lastCached > 0 ||
    lastCacheWrite > 0 ||
    lastOutput > 0 ||
    lastReasoning > 0;
  const lastSegment: CodexUsageSegmentCounts = {
    inputTokens: lastUncached,
    outputTokens: lastOutput,
    cacheReadTokens: lastCached,
    cacheCreateTokens: lastCacheWrite,
    reasoningTokens: lastReasoning,
  };

  const totalTokens = nonNegUsageCount(cumulativeTotal.totalTokens);
  const totalInputTotal = nonNegUsageCount(cumulativeTotal.inputTokens);
  const totalCached = nonNegUsageCount(cumulativeTotal.cachedInputTokens);
  const totalCacheWrite = nonNegUsageCount(cumulativeTotal.cacheWriteInputTokens);
  const totalOutput = nonNegUsageCount(cumulativeTotal.outputTokens);
  const totalReasoning = nonNegUsageCount(cumulativeTotal.reasoningOutputTokens);
  const hasAnyTotal =
    totalTokens > 0 ||
    totalInputTotal > 0 ||
    totalCached > 0 ||
    totalCacheWrite > 0 ||
    totalOutput > 0 ||
    totalReasoning > 0;

  if (!previous) {
    if (!hasBillableLast || !hasAnyTotal) return { segments: [], nextCursor: null };
    return {
      segments: [lastSegment],
      nextCursor: cloneCodexUsageBreakdown(cumulativeTotal),
    };
  }

  const prevTokens = nonNegUsageCount(previous.totalTokens);
  const prevInputTotal = nonNegUsageCount(previous.inputTokens);
  const prevCached = nonNegUsageCount(previous.cachedInputTokens);
  const prevCacheWrite = nonNegUsageCount(previous.cacheWriteInputTokens);
  const prevOutput = nonNegUsageCount(previous.outputTokens);
  const prevReasoning = nonNegUsageCount(previous.reasoningOutputTokens);

  const deltaInputTotal = Math.max(0, totalInputTotal - prevInputTotal);
  const deltaCached = Math.max(0, totalCached - prevCached);
  const deltaCacheWrite = Math.max(0, totalCacheWrite - prevCacheWrite);
  const deltaUncached = Math.max(0, deltaInputTotal - deltaCached - deltaCacheWrite);
  const deltaOutput = Math.max(0, totalOutput - prevOutput);
  const deltaReasoning = Math.max(0, totalReasoning - prevReasoning);
  const deltaBillableSum = deltaUncached + deltaOutput + deltaCached + deltaCacheWrite;
  const hasComponentAdvance =
    deltaInputTotal > 0 ||
    deltaCached > 0 ||
    deltaCacheWrite > 0 ||
    deltaOutput > 0 ||
    deltaReasoning > 0;
  const hasTotalAdvance = totalTokens > prevTokens;

  if (!hasComponentAdvance && !hasTotalAdvance) {
    return { segments: [], nextCursor: null };
  }

  const nextCursor: TokenUsageBreakdown = {
    totalTokens: Math.max(prevTokens, totalTokens),
    inputTokens: Math.max(prevInputTotal, totalInputTotal),
    cachedInputTokens: Math.max(prevCached, totalCached),
    ...(previous.cacheWriteInputTokens !== undefined || cumulativeTotal.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: Math.max(prevCacheWrite, totalCacheWrite) }
      : {}),
    outputTokens: Math.max(prevOutput, totalOutput),
    reasoningOutputTokens: Math.max(prevReasoning, totalReasoning),
  };

  if (deltaBillableSum > 0) {
    if (hasBillableLast) {
      if (
        deltaUncached === lastUncached &&
        deltaOutput === lastOutput &&
        deltaCached === lastCached &&
        deltaCacheWrite === lastCacheWrite
      ) {
        return { segments: [lastSegment], nextCursor };
      }
      if (
        deltaUncached >= lastUncached &&
        deltaOutput >= lastOutput &&
        deltaCached >= lastCached &&
        deltaCacheWrite >= lastCacheWrite
      ) {
        const gapSegment: CodexUsageSegmentCounts = {
          requestBoundaryUnknown: true,
          inputTokens: deltaUncached - lastUncached,
          outputTokens: deltaOutput - lastOutput,
          cacheReadTokens: deltaCached - lastCached,
          cacheCreateTokens: deltaCacheWrite - lastCacheWrite,
          reasoningTokens: Math.max(0, deltaReasoning - lastReasoning),
        };
        const hasGap =
          gapSegment.inputTokens > 0 ||
          gapSegment.outputTokens > 0 ||
          gapSegment.cacheReadTokens > 0 ||
          gapSegment.cacheCreateTokens > 0 ||
          gapSegment.reasoningTokens > 0;
        return {
          segments: hasGap ? [gapSegment, lastSegment] : [lastSegment],
          nextCursor,
        };
      }
    }
    return {
      segments: [{
        requestBoundaryUnknown: true,
        inputTokens: deltaUncached,
        outputTokens: deltaOutput,
        cacheReadTokens: deltaCached,
        cacheCreateTokens: deltaCacheWrite,
        reasoningTokens: deltaReasoning,
      }],
      nextCursor,
    };
  }

  if (deltaReasoning > 0) {
    return {
      segments: [{
        requestBoundaryUnknown: true,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        reasoningTokens: deltaReasoning,
      }],
      nextCursor,
    };
  }

  if (hasTotalAdvance && hasBillableLast) {
    return { segments: [lastSegment], nextCursor };
  }

  return { segments: [], nextCursor: null };
}

export class CodexAgent extends BaseAgent {
  readonly kind = 'codex' as const;
  readonly capabilities: Capabilities;
  /** Teammate instruction marker this process put into each recent thread (bounded); cleared by a compaction it sees. */
  private readonly deliveredTeammateInstructions = new Map<string, string>();

  /**
   * Hosts keyed by target — `'local'` 或 `remote:<remoteHostId>`。每个 target
   * 一个 AppServerHost (= 一个 codex app-server, 本地 spawn / 远端 daemon-bridged
   * 都对应自己的)。
   *
   * 为什么不是单 host: 用户可能同时开本地 session 和 ssh 远端 session, 两条路
   * 走不同 transport (StdioTransport vs SshDaemonTransport), 没法共用一个 host。
   * "1 agent N host" 是 codex 端做不到 "1 server N transport" 的必然后果。
   */
  private hosts = new Map<string, AppServerHost>();
  private skillDiscoveryHosts = new Set<AppServerHost>();
  private archiveHostKeys = new Set<string>();
  private inFlightMemoryPreps = new Set<Promise<unknown>>();

  private resolveMemoryScopeKeyForStart(
    workingDir: string,
    remoteHostId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return resolveMemoryScopeKey(workingDir, remoteHostId, signal ? { signal } : undefined);
  }

  /** Project the host's durable task status through Codex's own storage API. */
  async syncThreadArchiveState(opts: {
    threadId: string;
    archived: boolean;
    remoteHostId?: string;
    assertCurrent: () => void;
  }): Promise<void> {
    opts.assertCurrent();
    const storage = opts.remoteHostId ? undefined : await this.deps.resolveCodexThreadStorage?.(opts.threadId, { readOnly: true });
    if (!opts.remoteHostId && this.deps.resolveCodexThreadStorage && !storage) {
      throw new Error('Codex archive storage is unavailable');
    }
    opts.assertCurrent();
    let target: { key: string; host: AppServerHost } | undefined;
    // Unsubscribe does not release the native writer immediately. Use its host
    // when it still owns this thread; never kill a shared host to move a file.
    for (const [key, host] of this.hosts) {
      if (this.archiveHostKeys.has(key) || !host.writerCandidate) continue;
      if (opts.remoteHostId ? key !== hostKey(opts.remoteHostId) : !key.startsWith('local')) continue;
      let cursor: string | null = null;
      do {
        const page: { data: string[]; nextCursor?: string | null } = await host.request(
          'thread/loaded/list', { cursor }, { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
        );
        opts.assertCurrent();
        if (page.data.includes(opts.threadId)) { target = { key, host }; break; }
        cursor = page.nextCursor ?? null;
      } while (cursor);
      if (target) break;
    }
    const key = opts.remoteHostId ? hostKey(opts.remoteHostId)
      : `local:archive:${JSON.stringify(storage ? [storage.historyHome, storage.sqliteHome] : [])}`;
    await this.withHostOperation(async () => {
      opts.assertCurrent();
      if (target && this.hosts.get(target.key) === target.host) return target;
      if (!opts.remoteHostId) this.archiveHostKeys.add(key);
      const host = await this.getHost(opts.remoteHostId, undefined, {
        keyOverride: key, hostPurpose: 'control-plane',
        // Local archive hosts never run turns; skip the MCP bridge they would never use.
        ...(!opts.remoteHostId ? { nativeStorageOnly: true } : {}),
        ...(storage ? { historyHome: storage.historyHome, sqliteHome: storage.sqliteHome } : {}),
      });
      return { key, host };
    }, async (host) => {
      const init = await host.ensureStarted();
      opts.assertCurrent();
      const rollout = await syncCodexArchiveState(
        (method, params) => host.request(method, params, { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS }),
        opts.threadId, opts.archived, opts.assertCurrent,
      );
      opts.assertCurrent();
      if (!opts.remoteHostId) {
        const home = storage?.sqliteHome ?? init.codexHome;
        if (home) await this.deps.recordCodexThreadLocation?.(opts.threadId, home, rollout);
      }
    });
  }

  /** A backfill reuses one control host per storage root, then releases them. */
  async releaseArchiveHosts(): Promise<void> {
    for (const key of this.archiveHostKeys) {
      await this.retireHostKey(key, 'Codex archive sync finished', {
        failIfActive: true, logPrefix: 'codex archive host cleanup', throwOnShutdownFailure: true,
      });
      this.archiveHostKeys.delete(key);
    }
  }

  /**
   * getHost() 的 in-flight Promise 去重, per target — 创建过程含 3 个 await
   * (auth.getState / buildCodexEnv / prepareCodexExtraSpawnConfig), 不去重则
   * 启动期间并发 (skillHubScanner / startSession / IPC list) 各看到 hosts.get(...)=undefined,
   * 各自 spawn 一个 codex app-server 子进程, 第二个会覆盖 hosts.set(...), 第一个变孤儿。
   */
  private hostPromises = new Map<string, {
    promise: Promise<AppServerHost>;
    credentialMode: AgentCredentialMode | undefined;
    credentialModeResolved: boolean;
    generation: number;
    nativeSubscriptionAccount?: NativeSubscriptionAccount;
  }>();

  /** These hosts use an account capability, not the default Desktop auth adapter. */
  private readonly subscriptionAccountHosts = new WeakSet<AppServerHost>();

  /**
   * 本地 app-server 的 spawn-time 凭证形态(超集归一化后的实际 spawn 形态)。
   *
   * 方案 A(2026-07)后的复用语义:oauth-bearer spawn 是「订阅超集 host」——proxy 按
   * 请求/会话换网关 key,gateway-key 会话可直接复用它(见 canReuseCodexHostForCredentialMode),
   * 订阅与 API 会话得以并行,不再因来源切换重建 host。反向仍然重建:env-key spawn 的
   * 进程服务不了订阅会话。createHost 对本地 gateway-key 诉求做超集归一化(有 OAuth 时
   * 升格为 oauth-bearer spawn),登记的就是归一化后的形态。
   */
  private hostCredentialModes = new Map<string, AgentCredentialMode | undefined>();
  /**
   * createHost 时从(本来就要做的)auth.getState 推出的归一化凭证形态。
   * hostCredentialModes 登记实际 spawn 形态 —— getHost 快路径对实际形态与诉求
   * 做逐字比较(implicit-implicit / 同显式),零 IO;本表只在快路径
   * 不等、需要跨形态仲裁时参与 canReuseCodexHostForCredentialMode 比较(review P2:
   * 归一化解析含 fs,不允许进无条件路径)。
   */
  private hostEffectiveCredentialModes = new Map<string, AgentCredentialMode | undefined>();

  /**
   * target host 的生命周期版本。只在 agent 主动替换/销毁 host 时递增。
   * transport error 的同对象自愈不递增,保留现有 session 内恢复能力。
   */
  private hostGenerations = new Map<string, number>();

  /**
   * createHost 调用计数 —— 按 host key 诊断 in-flight 去重是否生效。
   * 正常每个 host key 的生命周期内每次 dispose 之间应该恰好 +1; 出现 >1 说明 hostPromise 去重失效
   * (旧 bug: 会 spawn 多个 codex app-server 子进程, 前面的变孤儿)。
   */
  private createHostSeqByKey = new Map<string, number>();

  /**
   * thread/start|resume 已开始但尚未 subscribeThread 的会话绑定计数。
   *
   * activeSubscriptions 只能覆盖已订阅的 session;这个 lease 补上 thread 创建成功到订阅
   * 建立前的短窗口,避免 credential switch 在中途 retire host 造成新会话 stale。
   */
  private hostSessionBindingLeases = new Map<string, number>();

  /**
   * 本地 host 凭证形态切换锁。
   *
   * 切换期间旧 host 还在 map 里,但已经进入 draining 状态;同 key 的新 getHost 必须先等
   * 当前切换完成,不能继续把新 session 挂到即将 retire 的旧 host 上。
   */
  private hostCredentialModeSwitches = new Map<string, Promise<void>>();

  /** 同 key 必须等旧 writer 退出；失败仅清本次 Promise，保留 Host 供下次重查。 */
  private retiringHosts = new Map<string, {
    host: AppServerHost;
    generation: number;
    promise: Promise<void> | null;
  }>();
  // Keep exact-process exit evidence even after its reusable registry entry is gone.
  private hostRetirementResults = new WeakMap<AppServerHost, Promise<void>>();

  /**
   * app-server 启动时返回的 $CODEX_HOME 绝对路径 (InitializeResponse.codexHome)。
   * 用来推 codex 自家 memory 数据目录 (<CODEX_HOME>/memories/), 进而把它加进 turn/start
   * 的 sandboxPolicy.workspaceWrite.writableRoots, 让 codex 内置 MemoryTool 写
   * memory_summary.md / MEMORY.md 时不被 "writing outside of the project" 预检拦掉。
   *
   * 启动时由 ensureStarted() 返回值填; dispose 后清零, 下次 host 重建再填。
   */
  private codexHome: string | null = null;

  /**
   * 各 app-server host 已 push 的 memoryOverride 值。
   *
   * memoryOverride 是 host 端的意图, app-server 是另一个进程, 不会自动同步; 必须主动
   * RPC (experimentalFeature/enablement/set) 推过去。本字段按 host key 记录
   * "上次 push 的值是什么", 让 ensureMemoryOverridePushed 可以判断 "需不需要再 push"。
   *
   * 重置时机:
   *  - host 重建/dispose: server 重启会丢内存 enablement, 清掉对应 key 让下次 ensure 再 push
   *  - setMemory 后立即 RPC 同步所有 live host; 无 live host 时在下一次 startSession ensure 时补齐
   */
  private memoryOverridePushedByHost = new Map<string, { enabled: boolean; process: object }>();
  private guardedMemoryDispatches = new WeakMap<AppServerHost, object>();
  constructor(deps: AgentDeps) {
    super(deps);
    this.capabilities = this.buildCapabilities(CAPABILITIES);
  }

  /**
   * Agent 内置 command —— 见 ./commands.ts。当前 codex 白名单为空,
   * 内置 slash 全走 app-server skills/list 归 'agent-skill' 类目。
   */
  override listAgentCommands(): AgentBuiltinCommand[] {
    return CODEX_AGENT_COMMANDS;
  }

  /**
   * Skill 扫描 —— 与老 listSlashCommands 共享同一套 listSkillsForCwd / 未授权静默处理,
   * 只是包成新的 AgentSkillCommand 形状(kind='agent-skill')。
   */
  override async listAgentSkills(opts: ListAgentSkillsOptions): Promise<ListAgentSkillsResult> {
    // Codex app-server 的 skills/list 强制要求 cwd；无项目的新对话用 HOME 作为
    // 查询上下文，既能发现全局 skills，又不会误带任意项目的 repo skills。
    const workingDir = opts.workingDir || os.homedir();
    try {
      const { skills, errors } = await this.listSkillsForCwd(
        workingDir,
        opts.forceReload ?? false,
        opts.remoteHostId,
      );
      const out: ListAgentSkillsResult = {
        skills: paletteVisibleCodexSkills(skills)
          .map((skill) => ({
            kind: 'agent-skill' as const,
            name: skill.name,
            description: skillDescription(skill),
            source: 'skill' as const,
            path: skill.path,
            scope: skill.scope,
            enabled: skill.enabled,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
      if (errors.length > 0) out.errors = errors;
      return out;
    } catch (err) {
      if (err instanceof AgentNotAuthenticatedError) {
        return { skills: [] };
      }
      throw err;
    }
  }

  /**
   * Codex customization 入口 —— 纯文件系统扫描，不触发 app-server。
   *
   * 扫描 ~/.agents/skills/ + ~/.codex/skills/ + project skill dirs。
   * 用于 SkillHub 管理页面（快速发现磁盘上的 skill）。
   * 运行时技能列表（command palette）走 listAgentSkills → RPC，不受影响。
   */
  async listCustomizations(opts: ListCustomizationsOptions): Promise<ListCustomizationsResult> {
    return this.deps.scanLocalCustomizations
      ? this.deps.scanLocalCustomizations('codex', opts)
      : scanCodexCustomizations(opts);
  }

  private async listSkillsForCwd(
    workingDir: string,
    forceReload: boolean,
    remoteHostId?: string,
  ): Promise<{ skills: SkillMetadata[]; errors: Array<{ path?: string; message: string }> }> {
    const discoverySignal = this.routeResolutionAbort.signal;
    try {
      return await this.withHostOperation(async () => remoteHostId
        ? { key: hostKey(remoteHostId), host: await this.getHost(remoteHostId) }
        : this.getUtilityHost(),
      host => this.listSkillsForHost(host, workingDir, forceReload));
    } catch (error) {
      if (remoteHostId || !(error instanceof AgentNotAuthenticatedError)) throw error;
      discoverySignal.throwIfAborted();
      const env = await buildCodexEnv(this.deps.auth, this.deps.runtimeConfig);
      discoverySignal.throwIfAborted();
      const host = new AppServerHost({
        createTransport: () => createStdioTransport({
          binaryPath: this.deps.binaryPath,
          env: useCodexHistoryHome(env, env.CODEX_HOME ?? path.join(os.homedir(), '.codex')),
          extraArgs: [
            ...(this.deps.disableCodexPluginRuntime ? ['--disable', 'plugins', '--disable', 'remote_plugin'] : []),
            '-c', 'cli_auth_credentials_store="ephemeral"',
          ],
          onProcessSpawned: (pid, child) => this.deps.registerLocalCodexAppServerProcess?.({ pid, child, role: 'control-plane-service' }),
        }),
        requireEphemeralAuth: true,
        logger: this.deps.logger,
        clientInfo: { name: 'cindy', version: '0.0.0' },
      });
      this.skillDiscoveryHosts.add(host);
      try {
        return await this.listSkillsForHost(host, workingDir, forceReload, CRITICAL_THREAD_RPC_TIMEOUT_MS);
      } finally {
        await host.retire('Codex skill discovery complete', { throwOnTransportError: true });
        this.skillDiscoveryHosts.delete(host);
      }
    }
  }

  /**
   * 本机的 Skill、插件与 MCP 逐项关闭(线程级覆盖)。不传 keep 时全部关闭(Review)；受邀者的
   * 托管会话用 keep 保留它自己的 Skill、Codex 自带 Skill 与经隧道的 MCP。
   */
  private async buildLocalCapabilityIsolationConfig(
    host: AppServerHost,
    workingDir: string,
    keep?: {
      skill: (skillPath: string, scope?: SkillMetadata['scope']) => boolean;
      mcpServer: (serverName: string) => boolean;
      plugin?: (pluginId: string) => boolean;
      allSkills?: true;
    },
  ): Promise<Record<string, unknown>> {
    const { skills, errors } = keep?.allSkills ? { skills: [], errors: [] } : await this.listSkillsForHost(
      host,
      workingDir,
      false,
      CRITICAL_THREAD_RPC_TIMEOUT_MS,
    );
    const unscopedSkillError = errors.find((error) => !error.path);
    if (unscopedSkillError && !keep?.skill('')) throw new Error(unscopedSkillError.message);

    const configResponse = await host.request<{ config?: Record<string, unknown> }>(
      Method.ConfigRead,
      { includeLayers: false },
      { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
    );
    const effectiveConfig = asRecord(configResponse.config);
    const configuredMcp = asRecord(effectiveConfig.mcp_servers);
    const configuredPlugins = asRecord(effectiveConfig.plugins);
    const configuredMcpServerNames = new Set(
      Object.entries(configuredMcp)
        .filter(([, serverConfig]) => hasCodexMcpTransport(serverConfig))
        .map(([serverName]) => serverName),
    );
    const transportConfiguredMcpServerNames = new Set(configuredMcpServerNames);
    for (const pluginConfig of Object.values(configuredPlugins)) {
      const pluginMcp = asRecord(asRecord(pluginConfig).mcp_servers);
      for (const [serverName, serverConfig] of Object.entries(pluginMcp)) {
        if (!hasCodexMcpTransport(serverConfig)) continue;
        transportConfiguredMcpServerNames.add(serverName);
      }
    }
    const unconfiguredRuntimeMcpServerNames = new Set<string>();
    let cursor: string | null = null;
    do {
      const status: CodexMcpServerStatusListResponse =
        await host.request<CodexMcpServerStatusListResponse>(
        Method.McpServerStatusList,
        { cursor, limit: 100, detail: 'toolsAndAuthOnly', threadId: null },
        { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
      );
      for (const server of status.data) {
        if (
          !transportConfiguredMcpServerNames.has(server.name) &&
          server.name !== CODEX_APPS_MCP_SERVER_NAME
        ) {
          unconfiguredRuntimeMcpServerNames.add(server.name);
        }
      }
      cursor = status.nextCursor;
    } while (cursor !== null);
    if (unconfiguredRuntimeMcpServerNames.size > 0) {
      throw new Error(
        `Codex reported runtime MCP servers without transport-bearing config: ${[
          ...unconfiguredRuntimeMcpServerNames,
        ].sort().join(', ')}`,
      );
    }

    const skillPaths = new Set([
      ...skills.filter((skill) => !keep?.skill(skill.path, skill.scope)).map((skill) => skill.path),
      ...errors.flatMap((error) => (error.path && !keep?.skill(error.path) ? [error.path] : [])),
    ]);
    const pluginIds = new Set(Object.keys(configuredPlugins));
    for (const skillPath of skillPaths) {
      const pluginId = pluginIdFromCodexSkillPath(skillPath);
      if (pluginId) pluginIds.add(pluginId);
    }

    const isolationConfig: Record<string, unknown> = {};
    if (skillPaths.size > 0) {
      isolationConfig['skills.config'] = [...skillPaths]
        .sort()
        .map((skillPath) => ({ path: skillPath, enabled: false }));
    }
    // Only configured MCP entries have a command/url transport that can
    // accept a per-thread `.enabled=false` merge. `codex_apps` is an
    // app-server builtin surfaced by mcpServerStatus/list but absent from
    // config/read; synthesizing an override for it makes Codex 0.145.0
    // reject thread/start with "invalid transport". Apps are isolated by
    // `features.apps=false` instead.
    for (const serverName of configuredMcpServerNames) {
      if (keep?.mcpServer(serverName)) continue;
      isolationConfig[
        `mcp_servers.${renderReviewConfigSegment(serverName)}.enabled`
      ] = false;
    }
    for (const pluginId of pluginIds) {
      if (!keep?.plugin?.(pluginId)) {
        isolationConfig[`plugins.${quoteReviewConfigSegment(pluginId)}.enabled`] = false;
      }
      const pluginMcp = asRecord(asRecord(configuredPlugins[pluginId]).mcp_servers);
      for (const [serverName, serverConfig] of Object.entries(pluginMcp)) {
        if (!hasCodexMcpTransport(serverConfig)) continue;
        isolationConfig[
          `plugins.${quoteReviewConfigSegment(pluginId)}.mcp_servers.${renderReviewConfigSegment(serverName)}.enabled`
        ] = false;
      }
    }
    return isolationConfig;
  }

  private async listSkillsForHost(
    host: AppServerHost,
    workingDir: string,
    forceReload: boolean,
    timeoutMs?: number,
  ): Promise<{ skills: SkillMetadata[]; errors: Array<{ path?: string; message: string }> }> {
    const params = {
      cwds: [workingDir],
      forceReload,
      perCwdExtraUserRoots: null,
    };
    const response = timeoutMs == null
      ? await host.request<SkillsListResponse>(Method.SkillsList, params)
      : await host.request<SkillsListResponse>(Method.SkillsList, params, { timeoutMs });
    const entry = response.data.find((item) => item.cwd === workingDir) ?? response.data[0];
    return {
      skills: entry?.skills ?? [],
      errors: (entry?.errors ?? []).map((err) => ({ path: err.path, message: err.message })),
    };
  }

  /**
   * 懒创建 host (但 spawn 由 ensureStarted 触发)。
   *
   * **Auth gate**: 第一次创建前先 `auth.getState()`,未授权直接抛
   * `AgentNotAuthenticatedError` — 不让 codex app-server 子进程在 "未登录" 状态下
   * 起来 (起来后 auth.json 即使写好也读不到,会导致首 turn 401)。
   *
   * 复合检查: 已经有 host 时不重复 getState — host 存在即说明之前授权过且 dispose
   * 钩子还没触发(logout 时会 dispose 清掉)。这样热路径 (每次 send) 不会多一次 fs 读。
   */
  private canReuseHostCredentialMode(
    currentMode: AgentCredentialMode | undefined,
    requestedMode: AgentCredentialMode | undefined,
  ): boolean {
    // 语义在 credential-mode.ts:两侧都是归一化后的形态,同族即复用;codex 额外放宽
    // 「oauth-bearer 超集 host 服务 gateway-key 会话」(方案 A,proxy 按请求换网关 key)。
    // 解析不出形态(undefined)保持保守语义要求重建,不把意图不明的会话挂到显式凭证进程上。
    return canReuseCodexHostForCredentialMode(currentMode, requestedMode);
  }

  private canReuseHostForCredentialRequest(
    host: AppServerHost,
    currentMode: AgentCredentialMode | undefined,
    requestedMode: AgentCredentialMode | undefined,
  ): boolean {
    if (!this.canReuseHostCredentialMode(currentMode, requestedMode)) return false;
    // provider-oauth(如 xAI)的真实鉴权和 model rewrite 都在 loopback proxy 内完成。
    // 如果当前 host 是 proxy 不可用时退化启动的直连 gateway host, family 虽然可复用,
    // 但请求会绕过 proxy 而误路由;必须重建或由 active-session gate fail closed。
    if (requestedMode === 'provider-oauth' && !host.isCodexProxyActive()) return false;
    // 超集复用(oauth-bearer host 承载 gateway-key 会话)同样硬依赖 proxy:换网关 key
    // 发生在 proxy 路由层,退化直连的 oauth host 上 key 会话会带 OAuth token 直打网关 → 401。
    if (
      requestedMode === 'gateway-key' &&
      currentMode === 'oauth-bearer' &&
      !host.isCodexProxyActive()
    ) return false;
    return true;
  }

  /**
   * oauth 超集 host 复用 gateway-key 诉求前，单独验证网关凭证仍然可用。
   * host 自己通过 OAuth auth gate 只能证明订阅身份有效，不能替代 API Key 校验；
   * 否则缺 key 的 XD 会话会被错误挂载，直到首个请求才以 401 失败。
   */
  private async assertSupersetRequestedCredentialAvailable(
    currentMode: AgentCredentialMode | undefined,
    requestedMode: AgentCredentialMode | undefined,
  ): Promise<void> {
    if (currentMode !== 'oauth-bearer' || requestedMode !== 'gateway-key') return;
    const state = await this.deps.auth.getState({ credentialMode: 'gateway-key' });
    if (!state.authenticated) {
      throw new AgentNotAuthenticatedError(
        'codex',
        `codex gateway credentials unavailable: ${state.errorReason ?? 'no_credentials'}`,
      );
    }
  }

  /**
   * 归一化本地会话的凭证形态:显式指定原样返回;未指定(providerId=null 的会话)则读
   * auth fallback 的 authSource 推出它实际会用的钥匙形态。返回值只用于 host 复用比较
   * 与登记,**不**改变 spawn 时传给 adapter 的 authOptions(spawn 行为字节级不变)。
   */
  private async resolveEffectiveLocalCredentialMode(
    requested: AgentCredentialMode | undefined,
  ): Promise<AgentCredentialMode | undefined> {
    if (requested) return requested;
    try {
      const state = await this.deps.auth.getState();
      const resolved = resolveEffectiveCredentialModeFromAuthSource(undefined, state.authSource);
      if (resolved) {
        // 只在跨形态仲裁时才会走到这里(懒解析),频率低;debug 级避免刷日志。
        this.deps.logger.debug('codex getHost: implicit credential mode resolved from auth fallback', {
          authSource: state.authSource,
          resolved,
        });
      } else {
        this.deps.logger.warn('codex getHost: implicit credential mode unresolved; keeping legacy strict comparison', {
          authenticated: state.authenticated,
          errorReason: state.errorReason,
        });
      }
      return resolved;
    } catch (error) {
      this.deps.logger.warn('codex getHost: implicit credential mode resolution failed; keeping legacy strict comparison', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private bumpHostGeneration(key: string): number {
    const next = (this.hostGenerations.get(key) ?? 0) + 1;
    this.hostGenerations.set(key, next);
    return next;
  }

  private acquireHostSessionBindingLease(key: string): () => void {
    this.hostSessionBindingLeases.set(key, (this.hostSessionBindingLeases.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.hostSessionBindingLeases.get(key) ?? 1) - 1;
      if (next <= 0) this.hostSessionBindingLeases.delete(key);
      else this.hostSessionBindingLeases.set(key, next);
    };
  }

  private hostActiveUseCount(
    key: string,
    host: AppServerHost,
    opts: { ignoreBindingLeases?: number } = {},
  ): number {
    const bindingLeases = Math.max(
      0,
      (this.hostSessionBindingLeases.get(key) ?? 0) - (opts.ignoreBindingLeases ?? 0),
    );
    return host.activeSubscriptions + bindingLeases;
  }

  private async shutdownHostForCredentialModeChange(
    key: string,
    host: AppServerHost,
    fromMode: AgentCredentialMode | undefined,
    toMode: AgentCredentialMode | undefined,
    opts: { ignoreBindingLeases?: number; forceRestart?: boolean } = {},
  ): Promise<void> {
    while (true) {
      const previous = this.hostCredentialModeSwitches.get(key);
      if (!previous) break;
      await previous.catch(() => undefined);
    }
    const run = this.shutdownHostForCredentialModeChangeUnlocked(key, host, fromMode, toMode, opts);
    this.hostCredentialModeSwitches.set(key, run);
    try {
      await run;
    } finally {
      if (this.hostCredentialModeSwitches.get(key) === run) {
        this.hostCredentialModeSwitches.delete(key);
      }
    }
  }

  private async waitForHostCredentialModeSwitch(key: string, skipConfigurationGuard = false): Promise<void> {
    while (true) {
      const switching = (!skipConfigurationGuard && !key.startsWith('remote:')
        ? this.hostCredentialModeSwitches.get(LOCAL_CONFIGURATION_CHANGE_KEY)
        : undefined) ?? this.hostCredentialModeSwitches.get(key);
      if (!switching) return;
      await switching.catch(() => undefined);
    }
  }

  /** Current local consumers, including unresolved startup which may freeze this credential. */
  getLocalHostKeysForCredentialMode(credentialMode?: AgentCredentialMode): string[] {
    return [...new Set([
      ...this.hosts.keys(), ...this.hostPromises.keys(),
      ...this.hostSessionBindingLeases.keys(), ...this.retiringHosts.keys(),
    ])].filter((candidate) => {
      if (candidate.startsWith('remote:')) return false;
      if (!credentialMode) return true;
      const mode = this.hostEffectiveCredentialModes.get(candidate)
        ?? this.hostCredentialModes.get(candidate)
        ?? this.hostPromises.get(candidate)?.credentialMode;
      return mode === undefined || mode === credentialMode;
    });
  }

  async beginLocalHostCredentialChange(
    reason = 'CodexAgent local credential state changed',
    options: { allLocalHosts?: boolean; credentialMode?: AgentCredentialMode; targetHostKey?: string; forceRetire?: boolean; busyError?: () => Error } = {},
  ): Promise<{
    affectedHostKeys: readonly string[];
    assertIdle(): void;
    retireActiveHost(assertWritable?: () => void): Promise<void>;
    finalize(): Promise<void>;
    release(): void;
  }> {
    const key = options.allLocalHosts ? LOCAL_MCP_REFRESH_KEY : hostKey();
    // Check and reserve in the same synchronous segment. An await-only gate
    // allows two callers to pass before either has installed its reservation.
    while (true) {
      const pending = options.allLocalHosts
        ? [...this.hostCredentialModeSwitches.values()]
        : [this.hostCredentialModeSwitches.get(LOCAL_MCP_REFRESH_KEY), this.hostCredentialModeSwitches.get(key)]
          .filter((value): value is Promise<void> => value !== undefined);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
    // 配置代次只在变更真正落地(host 被退役 / finalize 通过 busy 检查)时才推进。
    // 预约本身已经通过 hostCredentialModeSwitches 挡住新的 host 获取;若在预约时就推进代次,
    // 一次因 busy 被拒绝、随后 release 的变更也会让所有正在准备 host 的会话判定「路由已变」而
    // 重来——hook-control 每 2 秒重试一次被拒的 MCP 刷新时,新启动的 Codex 任务会连续撞满 7 次
    // 重试并以 LAZY_CREATE_FAILED 收场(2026-10-19 实排:伙伴会话长时间 busy,窗口期内任何 Codex
    // 任务都无法启动)。
    let generationBumped = false;
    const commitConfigurationChange = (): void => {
      if (generationBumped) return;
      generationBumped = true;
      this.bumpHostGeneration(LOCAL_CONFIGURATION_CHANGE_KEY);
    };

    let releaseSwitch!: () => void;
    const switchPromise = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    this.hostCredentialModeSwitches.set(key, switchPromise);
    let released = false;
    let hostRetired = false;

    const cleanup = (): void => {
      if (released) return;
      released = true;
      if (this.hostCredentialModeSwitches.get(key) === switchPromise) {
        this.hostCredentialModeSwitches.delete(key);
      }
      releaseSwitch();
    };

    const affectedKeys = (): string[] => options.allLocalHosts
      ? this.getLocalHostKeysForCredentialMode(options.credentialMode)
        .filter((candidate) => options.targetHostKey === undefined || candidate === options.targetHostKey)
      : [key];
    const activeUseCount = (): number => affectedKeys().reduce((count, candidate) => {
      const host = this.hosts.get(candidate);
      return count + (host
        ? this.hostActiveUseCount(candidate, host)
        : (this.hostSessionBindingLeases.get(candidate) ?? 0))
        + (options.allLocalHosts && this.hostPromises.has(candidate) ? 1 : 0);
    }, 0);
    const retire = async (assertWritable?: () => void): Promise<void> => {
      for (const candidate of affectedKeys()) {
        assertWritable?.();
        await this.retireHostKey(candidate, reason, {
          failIfActive: options.allLocalHosts === true && options.forceRetire !== true,
          rejectBeforeMutation: options.allLocalHosts === true && options.forceRetire !== true,
          logPrefix: 'codex local credential hard cut',
          throwOnShutdownFailure: true,
        });
      }
      assertWritable?.();
      commitConfigurationChange();
    };

    return {
      affectedHostKeys: affectedKeys(),
      assertIdle: () => {
        const count = activeUseCount();
        if (count > 0) {
          throw options.busyError?.() ?? new Error(
            `Cannot restart local Codex host while ${count} active Codex session(s) are attached`,
          );
        }
      },
      retireActiveHost: async (assertWritable) => {
        if (released || hostRetired) return;
        await retire(assertWritable);
        hostRetired = true;
      },
      finalize: async () => {
        if (released) return;
        try {
          if (!hostRetired) {
            if (options.allLocalHosts) {
              if (!options.forceRetire && activeUseCount() > 0) throw options.busyError?.() ?? new Error('Cannot refresh MCP while local Codex hosts are active or starting');
              await retire();
            } else {
              await this.disposeLocalHostForCredentialChangeUnlocked(key, reason);
              commitConfigurationChange();
            }
          }
        } finally {
          cleanup();
        }
      },
      release: cleanup,
    };
  }

  private async shutdownHostForCredentialModeChangeUnlocked(
    key: string,
    host: AppServerHost,
    fromMode: AgentCredentialMode | undefined,
    toMode: AgentCredentialMode | undefined,
    opts: { ignoreBindingLeases?: number; forceRestart?: boolean } = {},
  ): Promise<void> {
    if (this.hosts.get(key) !== host) return;
    const currentMode = this.hostCredentialModes.get(key);
    // 仲裁用归一化形态(登记于 createHost,零额外 IO);缺失时回退原始形态。
    const currentEffective = this.hostEffectiveCredentialModes.get(key) ?? currentMode;
    if (
      !opts.forceRestart
      && this.canReuseHostForCredentialRequest(host, currentEffective, toMode)
    ) {
      return;
    }

    let activeUseCount = this.hostActiveUseCount(key, host, opts);
    const coordinator = this.deps.prepareCodexLocalCredentialModeSwitch;
    if (coordinator) {
      await coordinator({
        hostKey: key,
        fromMode: currentMode,
        fromModeEffective: currentEffective,
        toMode,
        activeSubscriptions: activeUseCount,
      });
      if (this.hosts.get(key) !== host) return;
      activeUseCount = this.hostActiveUseCount(key, host, opts);
      if (activeUseCount > 0) {
        throw new Error(
          `Cannot switch Codex credential mode; active Codex session(s) still attached after coordination: ${activeUseCount}`,
        );
      }
    } else if (activeUseCount > 0) {
      throw new Error(
        `Cannot switch Codex credential mode while ${activeUseCount} active Codex session(s) are attached`,
      );
    }

    this.deps.logger.info('codex createHost: credential mode changed, restarting local app-server', {
      key,
      fromMode: currentMode ?? fromMode ?? 'fallback',
      fromModeEffective: currentEffective ?? 'unresolved',
      toMode: toMode ?? 'fallback',
      forcedBySubagentRoutingProfile: opts.forceRestart === true,
    });
    const retirement = this.beginHostRetirement(key, host, 'CodexAgent credential mode changed');
    this.hosts.delete(key);
    this.hostCredentialModes.delete(key);
    this.hostEffectiveCredentialModes.delete(key);
    this.memoryOverridePushedByHost.delete(key);
    this.bumpHostGeneration(key);
    if (key === hostKey()) this.codexHome = null;
    this.createHostSeqByKey.delete(key);
    try {
      await retirement;
    } catch (error) {
      this.deps.logger.warn('codex host shutdown after credential mode change failed', {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private routeResolutionAbort = new AbortController();

  private async resolveLocalAuthSelection(providerId: string | null | undefined, model: string) {
    const signal = this.routeResolutionAbort.signal;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      await awaitCodexRouteSelection(this.waitForHostCredentialModeSwitch(LOCAL_CONFIGURATION_CHANGE_KEY), signal);
      signal.throwIfAborted();
      const generation = this.hostGenerations.get(LOCAL_CONFIGURATION_CHANGE_KEY);
      const resolved = await awaitCodexRouteSelection(
        Promise.resolve(this.deps.resolveCodexLocalAuthPolicy?.(providerId, model, signal) ?? 'legacy-shared'), signal,
      );
      signal.throwIfAborted();
      const policy = typeof resolved === 'string' ? resolved : resolved.policy;
      const isCurrent = () => !signal.aborted
        && generation === this.hostGenerations.get(LOCAL_CONFIGURATION_CHANGE_KEY)
        && !this.hostCredentialModeSwitches.has(LOCAL_CONFIGURATION_CHANGE_KEY)
        && (typeof resolved === 'string' || resolved.isCurrent());
      if (isCurrent()) return { policy, isCurrent };
      if (attempt >= 7) throw new CodexRouteSelectionChangedError('Codex route changed repeatedly during selection', false);
    }
  }

  private async getHost(
    remoteHostId?: string,
    credentialMode?: AgentCredentialMode,
    opts: {
      nativeSubscriptionAccount?: NativeSubscriptionAccount;
      providerId?: string;
      ignoreBindingLeases?: number;
      routeIsCurrent?: () => boolean;
      routeSignal?: AbortSignal;
      reuseExistingUtilityHost?: boolean;
      localAuthPolicy?: 'isolated' | 'legacy-shared';
      keyOverride?: string;
      hostPurpose?: 'control-plane' | 'review' | 'custom-context';
      /** Archive-only control host: native storage RPCs, no turns, no MCP bridge. */
      nativeStorageOnly?: boolean;
      localToolCatalog?: string;
      customContextModel?: string;
      customContextWindow?: number;
      customContextProviderId?: string | null;
      sqliteHome?: string;
      historyHome?: string;
      /** 受邀者任务的 app-server：值是分享给它的供应商(见 prepareCodexExtraSpawnConfig)。 */
      deviceHostedGuestProviderId?: string;
      deviceHostedGuestSessionId?: string;
      deviceHostedGuestModelIds?: readonly string[];
    } = {},
  ): Promise<AppServerHost> {
    const key = opts.keyOverride ?? (opts.providerId ? `local-account:${opts.providerId}` : hostKey(remoteHostId));
    const assertRouteCurrent = (): void => {
      if (opts.routeIsCurrent && !opts.routeIsCurrent()) throw new CodexRouteSelectionChangedError();
    };
    // spawnMode = 调用方原始诉求(undefined 保持 adapter fallback,spawn 行为不变)。
    // 复用判定分两级(review P2:归一化解析走 getState、含 reconcile/fs,不允许进
    // 无条件路径):
    //   快路径:原始诉求与登记的原始形态逐字相等(implicit-implicit / 同显式)→
    //           直接复用,零 IO,与本次改动前的行为完全一致;
    //   仲裁路径:快路径不等时,才把隐式诉求懒解析成归一化形态(同一次 getHost 内
    //           memo,显式诉求无需解析),与登记的归一化形态(createHost 时零额外
    //           IO 推出)做 canReuseCodexHostForCredentialMode 同族比较。
    const spawnMode = remoteHostId ? undefined : credentialMode;
    let requestedEffectiveMemo: { value: AgentCredentialMode | undefined } | null =
      remoteHostId || credentialMode ? { value: spawnMode } : null;
    const resolveRequestedEffective = async (): Promise<AgentCredentialMode | undefined> => {
      if (!requestedEffectiveMemo) {
        requestedEffectiveMemo = { value: await this.resolveEffectiveLocalCredentialMode(undefined) };
      }
      return requestedEffectiveMemo.value;
    };
    const hasCompatibleSubagentRoutingProfile = async (
      host: AppServerHost,
      hostCredentialMode?: AgentCredentialMode,
    ): Promise<boolean> => {
      if (this.deps.resolveCodexSubagentRoutingSignature) {
        const signature = host.getSubagentRoutingSignature() ?? 'default';
        const desired = await this.deps.resolveCodexSubagentRoutingSignature(
          this.deps.mcpProviders ?? [],
          {
            ...(opts.providerId ? { providerId: opts.providerId } : {}),
            credentialMode: hostCredentialMode,
            ...(opts.hostPurpose ? { hostPurpose: opts.hostPurpose } : {}),
            ...(opts.deviceHostedGuestProviderId
              ? { deviceHostedGuestProviderId: opts.deviceHostedGuestProviderId }
              : {}),
          },
        );
        return signature === desired;
      }
      const profile = host.getSubagentRoutingProfile();
      if (profile === 'default' || profile === 'smart') return true;
      const requested = await resolveRequestedEffective();
      return profile === 'oauth-default'
        ? requested === 'oauth-bearer'
        : requested !== 'oauth-bearer';
    };
    const canReuseRegistered = async (
      host: AppServerHost,
      registeredRaw: AgentCredentialMode | undefined,
      registeredEffective: AgentCredentialMode | undefined,
    ): Promise<boolean> => {
      if (registeredRaw === spawnMode) {
        return spawnMode !== 'provider-oauth' || host.isCodexProxyActive();
      }
      const requested = await resolveRequestedEffective();
      const current = registeredEffective ?? registeredRaw;
      if (!this.canReuseHostForCredentialRequest(host, current, requested)) return false;
      await this.assertSupersetRequestedCredentialAvailable(current, requested);
      return true;
    };
    while (true) {
      if (!remoteHostId) await awaitCodexRouteSelection(this.waitForHostCredentialModeSwitch(key), opts.routeSignal);
      assertRouteCurrent();
      const retiring = this.retiringHosts.get(key);
      if (retiring) {
        await this.beginHostRetirement(key, retiring.host, 'recheck retirement before Host reuse');
        continue;
      }

      const existing = this.hosts.get(key);
      if (existing) {
        // Preserve getUtilityHost's reuse semantics if a switch finished while it awaited getHost.
        if (opts.reuseExistingUtilityHost) return existing;
        const currentMode = this.hostCredentialModes.get(key);
        const currentEffective = this.hostEffectiveCredentialModes.get(key);
        const subagentRoutingProfileCompatible = remoteHostId
          || await hasCompatibleSubagentRoutingProfile(
            existing,
            currentEffective ?? currentMode,
          );
        if (
          remoteHostId
          || (subagentRoutingProfileCompatible
            && await canReuseRegistered(existing, currentMode, currentEffective))
        ) {
          if (this.hosts.get(key) !== existing || this.retiringHosts.has(key)
            || (!remoteHostId && this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY))) continue;
assertRouteCurrent();
          return existing;
        }
        await this.shutdownHostForCredentialModeChange(
          key,
          existing,
          currentMode,
          await resolveRequestedEffective(),
          {
            ...opts,
            forceRestart: !subagentRoutingProfileCompatible,
          },
        );
        continue;
      }

      const inflight = this.hostPromises.get(key);
      if (inflight) {
        if (opts.reuseExistingUtilityHost) {
          await inflight.promise;
          continue;
        }
        // inflight 的归一化形态要等 createHost 内 getState 完成才知道,这里按
        // undefined(保守)参与仲裁:跨形态请求会走重建,与改动前语义一致。
        // in-flight host 还不知道 codexProxyActive。provider-oauth 只复用同为 provider-oauth
        // 的 in-flight host(该路径 proxy 不可用会 fatal reject);不挂到 gateway/oauth 启动中的
        // host 上,避免它最终退化成 non-proxy 直连进程。
        const mayReuseInflight = !(spawnMode === 'provider-oauth' && inflight.credentialMode !== 'provider-oauth');
        // gateway-key 冷启动可能在 createHost 内升格成 oauth-bearer。若并发的订阅
        // 会话恰好在 auth fallback 尚未返回时进来，先等同一个 in-flight host 定型，
        // 再按注册后的实际形态仲裁；不能提前 supersede，避免无意义双 spawn。
        const mayResolveAsOauthSuperset =
          !inflight.credentialModeResolved &&
          spawnMode === 'oauth-bearer' &&
          inflight.credentialMode === 'gateway-key';
        if (remoteHostId || mayResolveAsOauthSuperset || (mayReuseInflight && (
          inflight.credentialMode === spawnMode ||
          this.canReuseHostCredentialMode(inflight.credentialMode, await resolveRequestedEffective())
        ))) {
          if (remoteHostId) {
            const host = await inflight.promise;
            if (this.hosts.get(key) !== host || this.retiringHosts.has(key)) continue;
            return host;
          }
          let inflightHost: AppServerHost;
          try {
            inflightHost = await inflight.promise;
          } catch (error) {
            if (!mayResolveAsOauthSuperset) throw error;
            // 订阅请求只是在等待 gateway-key 冷启动完成凭据校验、确认它是否会
            // 升格成 OAuth 超集 host；若该校验自身失败(缺 key / key 过期),不能把
            // gateway 的失败传染给凭据有效的订阅会话。failed promise 的 finally
            // 已清掉 hostPromises，重新仲裁会独立创建 oauth-bearer host。
            this.deps.logger.warn('codex getHost: unresolved gateway inflight failed; retrying OAuth host independently', {
              error: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
          const registeredRaw = this.hostCredentialModes.get(key) ?? inflight.credentialMode;
          const registeredEffective = this.hostEffectiveCredentialModes.get(key);
          if (
            await hasCompatibleSubagentRoutingProfile(
              inflightHost,
              registeredEffective ?? registeredRaw,
            )
            && await canReuseRegistered(inflightHost, registeredRaw, registeredEffective)
          ) {
            if (this.hosts.get(key) !== inflightHost || this.retiringHosts.has(key)
              || this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY)) continue;
assertRouteCurrent();
            return inflightHost;
          }
          continue;
        }
        const requestedEffective = await resolveRequestedEffective();
        const currentInflight = this.hostPromises.get(key);
        if (currentInflight?.promise === inflight.promise) {
          this.hostPromises.delete(key);
        }
        inflight.promise.then(
          async (inflightHost) => {
            if (this.hosts.get(key) === inflightHost) {
              const subagentRoutingProfileCompatible =
                await hasCompatibleSubagentRoutingProfile(
                  inflightHost,
                  this.hostEffectiveCredentialModes.get(key) ?? inflight.credentialMode,
                );
              await this.shutdownHostForCredentialModeChange(
                key,
                inflightHost,
                inflight.credentialMode,
                requestedEffective,
                {
                  ...opts,
                  forceRestart: !subagentRoutingProfileCompatible,
                },
              );
              return;
            }
            await inflightHost.retire('CodexAgent credential mode changed while host was starting');
          },
          () => undefined,
        ).catch(() => undefined);
      }

      if (this.retiringHosts.has(key) || this.hosts.has(key) || this.hostPromises.has(key)) continue;
      if (!remoteHostId && this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY)) continue;
      assertRouteCurrent();
      const generation = this.bumpHostGeneration(key);
      // 超集归一化发生在 createHost 内(gateway-key → oauth-bearer);通过回调同步
      // in-flight 登记,让并发的 oauth-bearer 诉求命中复用而不是 supersede 重建。
      let inflightEntry: {
        promise: Promise<AppServerHost>;
        credentialMode: AgentCredentialMode | undefined;
        credentialModeResolved: boolean;
        generation: number;
        nativeSubscriptionAccount?: NativeSubscriptionAccount;
      } | null = null;
      const promise = this.createHost(
        remoteHostId,
        key,
        spawnMode,
        generation,
        (resolvedMode) => {
          if (inflightEntry) {
            inflightEntry.credentialMode = resolvedMode;
            inflightEntry.credentialModeResolved = true;
          }
        },
        opts.hostPurpose,
        opts.customContextModel,
        opts.customContextWindow,
        opts.providerId,
        opts.sqliteHome,
        opts.historyHome,
        opts.localAuthPolicy,
        opts.routeIsCurrent,
        opts.deviceHostedGuestProviderId,
        opts.nativeStorageOnly,
        opts.deviceHostedGuestSessionId,
        opts.deviceHostedGuestModelIds,
        opts.localToolCatalog,
        opts.customContextProviderId,
        opts.nativeSubscriptionAccount,
      ).finally(() => {
        // 成功: this.hosts 已赋值, 后续走快路径; 失败: 清掉 promise 让下次调用能重试
        const current = this.hostPromises.get(key);
        if (current?.promise === promise) this.hostPromises.delete(key);
      });
      inflightEntry = {
        promise,
        credentialMode: spawnMode,
        credentialModeResolved: remoteHostId !== undefined || spawnMode !== 'gateway-key',
        generation,
        nativeSubscriptionAccount: opts.nativeSubscriptionAccount,
      };
      this.hostPromises.set(key, inflightEntry);
      const host = await promise;
      if (this.hosts.get(key) !== host || this.retiringHosts.has(key)
        || (!remoteHostId && this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY))) continue;
assertRouteCurrent();
      return host;
    }
  }

  /** Reserve the returned host before handing it to a non-thread operation. */
  private async acquireHostOperation(
    getHost: () => Promise<{ key: string; host: AppServerHost }>,
  ): Promise<{ key: string; host: AppServerHost; release: () => void }> {
    while (true) {
      const { key, host } = await getHost();
      if (key.startsWith('remote:')) return { key, host, release: () => {} };
      // No await between validation and reservation, including after getHost resolves.
      if (this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY)
        || this.hostCredentialModeSwitches.has(key)
        || this.retiringHosts.has(key)
        || this.hosts.get(key) !== host) {
        await this.waitForHostCredentialModeSwitch(key);
        continue;
      }
      const generation = this.hostGenerations.get(key);
      const release = this.acquireHostSessionBindingLease(key);
      return { key, host, release: () => {
        if (this.hostGenerations.get(key) === generation) release();
      } };
    }
  }

  private async withHostOperation<T>(
    getHost: () => Promise<{ key: string; host: AppServerHost }>,
    operation: (host: AppServerHost, key: string) => Promise<T>,
  ): Promise<T> {
    const { key, host, release } = await this.acquireHostOperation(getHost);
    try {
      return await operation(host, key);
    } finally {
      release();
    }
  }

  private async getUtilityHost(): Promise<{ key: string; host: AppServerHost }> {
    const key = hostKey();
    while (true) {
      await this.waitForHostCredentialModeSwitch(key);
      if (this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY)) continue;
      const retiring = this.retiringHosts.get(key);
      if (retiring) {
        await this.beginHostRetirement(key, retiring.host, 'recheck retirement before utility use');
        continue;
      }
      const existing = this.hosts.get(key);
      if (existing) return { key, host: existing };
      const inflight = this.hostPromises.get(key);
      if (!inflight) return { key, host: await this.getHost(undefined, undefined, { reuseExistingUtilityHost: true }) };
      const host = await inflight.promise;
      if (this.hosts.get(key) !== host || this.retiringHosts.has(key)) continue;
      return { key, host };
    }
  }

  /** Start the local OAuth host used by non-model account control-plane RPCs. */
  private async withStartedAccountHost<T>(providerId: string | undefined, operation: (host: AppServerHost) => Promise<T>, startupTimeoutMs?: number): Promise<T> {
    const credentialMode = 'oauth-bearer';
    const key = providerId ? `local-account:${providerId}:control-plane` : localControlPlaneHostKey(credentialMode);
    return this.withHostOperation(async () => ({
      key,
      host: await this.getHost(undefined, credentialMode, { providerId, keyOverride: key, hostPurpose: 'control-plane' }),
    }), async (host) => {
      const init = startupTimeoutMs
        ? await host.ensureStartedWithTimeout(startupTimeoutMs, 'account token refresh')
        : await host.ensureStarted();
      if (init.codexHome && !providerId) this.codexHome = init.codexHome;
      return operation(host);
    });
  }

  /** Read one SSH host's complete native catalog without publishing it as local discovery. */
  async listRemoteModels(remoteHostId: string): Promise<CodexModelListResponse['data']> {
    if (!remoteHostId) throw new Error('SSH host is required');
    return this.withHostOperation(async () => ({
      key: hostKey(remoteHostId), host: await this.getHost(remoteHostId),
    }), async (host, key) => {
      await host.ensureStartedWithTimeout(CODEX_MODEL_REFRESH_DEADLINE_MS, 'remote model list');
      const deadline = Date.now() + CODEX_MODEL_REFRESH_DEADLINE_MS;
      const models = await listCodexModels((cursor) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new AppServerRequestTimeoutError('remote model list', CODEX_MODEL_REFRESH_DEADLINE_MS);
        return host.request<CodexModelListResponse>(Method.ModelList,
          { cursor, limit: 100, includeHidden: false },
          { timeoutMs: Math.min(remaining, CODEX_MODEL_LIST_RPC_TIMEOUT_MS) });
      });
      if (this.hosts.get(key) !== host) throw new Error('SSH Codex connection changed');
      return models;
    });
  }

  /**
   * 向本地 app-server 实时读取完整模型清单并交给宿主。
   * 不能只读 models_cache.json：OAuth 登录前会清旧 cache，model/list 也是 cache ready barrier。
   */
  override async refreshLocalModels(options?: RefreshLocalModelsOptions): Promise<boolean> {
    const nativeSubscriptionAccount = options?.[NATIVE_SUBSCRIPTION_ACCOUNT];
    const credentialMode = nativeSubscriptionAccount ? 'oauth-bearer' : options?.credentialMode;
    if (!credentialMode) return this.refreshLocalModelsWithinDeadline(options);

    const key = codexLocalAuthHostIdentity(
      nativeSubscriptionAccount ? `local-account:${nativeSubscriptionAccount.id}:models` : options?.providerId ? `local-account:${options.providerId}:models` : localControlPlaneHostKey(credentialMode),
      credentialMode === 'gateway-key' || credentialMode === 'provider-oauth' ? 'isolated' : 'legacy-shared',
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new AppServerRequestTimeoutError('model refresh', CODEX_MODEL_REFRESH_DEADLINE_MS));
      }, CODEX_MODEL_REFRESH_DEADLINE_MS);
    });
    try {
      return await Promise.race([
        this.refreshLocalModelsWithinDeadline(options),
        deadline,
      ]);
    } catch (error) {
      if (error instanceof AppServerRequestTimeoutError) {
        await this.retireHostKey(key, 'Codex control-plane model refresh timed out', {
          failIfActive: false,
          logPrefix: 'codex model refresh',
        });
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async refreshLocalModelsWithinDeadline(
    options?: RefreshLocalModelsOptions,
  ): Promise<boolean> {
    const nativeSubscriptionAccount = options?.[NATIVE_SUBSCRIPTION_ACCOUNT];
    const credentialMode = nativeSubscriptionAccount ? 'oauth-bearer' : options?.credentialMode;
    // 显式 provider 刷新使用独立 control-plane app-server。不能为了发一次 model/list
    // 切换共享 local host 的凭证形态：切换协调器会关闭空闲会话，忙碌会话则直接拒绝。
    const key = codexLocalAuthHostIdentity(
      nativeSubscriptionAccount ? `local-account:${nativeSubscriptionAccount.id}:models` : options?.providerId ? `local-account:${options.providerId}:models` : credentialMode
        ? localControlPlaneHostKey(credentialMode) : hostKey(),
      credentialMode === 'gateway-key' || credentialMode === 'provider-oauth' ? 'isolated' : 'legacy-shared',
    );
    return this.withHostOperation(async () => ({
      key: credentialMode ? key : hostKey(),
      host: credentialMode
        ? await this.getHost(undefined, credentialMode, {
          providerId: options?.providerId,
          nativeSubscriptionAccount,
          ...(credentialMode === 'gateway-key' || credentialMode === 'provider-oauth'
            ? { localAuthPolicy: 'isolated' as const } : {}),
          keyOverride: key,
          hostPurpose: 'control-plane',
        })
        : (await this.getUtilityHost()).host,
    }), async (host) => {
      const init = await host.ensureStarted();
      // API capability probes use an isolated control plane, not the shared history home.
      if (init.codexHome && !options?.providerId && !nativeSubscriptionAccount && credentialMode !== 'provider-oauth') this.codexHome = init.codexHome;

      const models: CodexModelListResponse['data'] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      try {
        do {
          const page: CodexModelListResponse = await host.request<CodexModelListResponse>(
            Method.ModelList,
            {
              cursor,
              limit: 100,
              includeHidden: false,
            },
            { timeoutMs: CODEX_MODEL_LIST_RPC_TIMEOUT_MS },
          );
          models.push(...(Array.isArray(page.data) ? page.data : []));
          const next: string | null = typeof page.nextCursor === 'string' && page.nextCursor.length > 0
            ? page.nextCursor
            : null;
          if (next && seenCursors.has(next)) {
            throw new Error(`Codex app-server model/list repeated cursor: ${next}`);
          }
          if (next) seenCursors.add(next);
          cursor = next;
        } while (cursor !== null);
      } catch (error) {
        if (credentialMode && error instanceof AppServerRequestTimeoutError) {
          await this.retireHostKey(key, 'Codex control-plane model/list timed out', {
            failIfActive: false,
            logPrefix: 'codex model list refresh',
          });
        }
        throw error;
      }

      // Auth 切换 / logout 可能在分页请求期间 retire 旧 host。旧账号的迟到响应绝不能
      // 覆盖新账号目录；只有仍登记为当前 local host 的结果才允许交给宿主。
      if (this.hosts.get(key) !== host) return false;
      if (options?.onModelsListed) await options.onModelsListed(models);
      else if (!this.deps.onCodexLocalModelsListed) return false;
      else if (options?.providerId) await this.deps.onCodexLocalModelsListed(models, options.providerId);
      else await this.deps.onCodexLocalModelsListed(models);
      return true;
    });
  }

  /** Read ChatGPT subscription windows and banked reset credits via app-server RPC. */
  override async readAccountRateLimits(providerId?: string): Promise<AccountRateLimitsResponse> {
    // This RPC is credential-specific, unlike model/list or memory utilities. Requiring
    // oauth-bearer prevents a gateway/provider host from reading or mutating the wrong
    // account context; getHost refuses to replace a differently-authenticated active host.
    return this.withStartedAccountHost(providerId,
      host => readAccountRateLimitsWithRefresh((method, params, options) => host.request(method, params, options)),
      CODEX_ACCOUNT_RATE_LIMITS_TIMEOUT_MS);
  }

  /** Consume one reset credit on the non-model app-server control plane. */
  override async consumeAccountRateLimitResetCredit(
    params: ConsumeAccountRateLimitResetCreditParams,
    providerId?: string,
  ): Promise<ConsumeAccountRateLimitResetCreditResponse> {
    return this.withStartedAccountHost(providerId,
      host => host.request<ConsumeAccountRateLimitResetCreditResponse>(Method.AccountRateLimitResetCreditConsume, params));
  }

  private async createHost(
    remoteHostId: string | undefined,
    key: string,
    credentialMode: AgentCredentialMode | undefined,
    generation: number,
    onSpawnCredentialModeResolved?: (mode: AgentCredentialMode | undefined) => void,
    hostPurpose?: 'control-plane' | 'review' | 'custom-context',
    customContextModel?: string,
    customContextWindow?: number,
    providerId?: string,
    sqliteHome?: string,
    historyHome?: string,
    localAuthPolicy?: 'isolated' | 'legacy-shared',
    routeIsCurrent?: () => boolean,
    deviceHostedGuestProviderId?: string,
    nativeStorageOnly?: boolean,
    deviceHostedGuestSessionId?: string,
    deviceHostedGuestModelIds?: readonly string[],
    localToolCatalog?: string,
    customContextProviderId?: string | null,
    nativeSubscriptionAccount?: NativeSubscriptionAccount,
  ): Promise<AppServerHost> {
    const assertCurrentGeneration = (stage: string): void => {
      if (routeIsCurrent && !routeIsCurrent()) throw new CodexRouteSelectionChangedError();
      if ((this.hostGenerations.get(key) ?? 0) === generation) return;
      throw new Error(`Codex app-server host creation was superseded before ${stage}`);
    };
    // 方案 A(订阅超集 spawn):本地 gateway-key 诉求且 auth fallback 实际持有 OAuth 时,
    // 升格为 oauth-bearer spawn。超集进程经 proxy 按会话换网关 key(XD/折扣计费不变),
    // 同时还能服务订阅会话 —— 订阅/API 会话真正并行,不再因来源切换重建 host 排队。
    let spawnCredentialMode = credentialMode;
    let requestedGatewayState: AuthState | null = null;
    if (!remoteHostId && localAuthPolicy !== 'isolated' && credentialMode === 'gateway-key') {
      // 即使升格为 OAuth spawn,API 会话的出口仍依赖 gateway key,必须先验证原诉求。
      requestedGatewayState = await this.deps.auth.getState({ credentialMode: 'gateway-key' });
      assertCurrentGeneration('gateway credential validation');
      if (!requestedGatewayState.authenticated) {
        throw new AgentNotAuthenticatedError(
          'codex',
          `codex gateway credentials unavailable: ${requestedGatewayState.errorReason ?? 'no_credentials'}`,
        );
      }
      // 受邀者任务的 app-server 不升格：超集进程会带上本机用户的订阅登录，受邀者只能用分享的供应商。
      if (!deviceHostedGuestProviderId) {
        try {
          const fallbackState = await this.deps.auth.getState();
          if (fallbackState.authenticated && fallbackState.authSource === 'oauth') {
            spawnCredentialMode = 'oauth-bearer';
            this.deps.logger.info('codex createHost: upgrading gateway-key spawn to oauth superset host', { key });
          }
        } catch (error) {
          this.deps.logger.warn('codex createHost: superset spawn resolution failed; keeping gateway-key spawn', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        assertCurrentGeneration('superset spawn resolution');
      }
    }

    // 超集升格硬依赖 proxy。proxy 不可用时降级回原 gateway-key spawn 重来一轮;
    // 降级后 upgraded=false,循环至多跑两轮必收敛。
    const baseExtraArgs = !remoteHostId && this.deps.disableCodexPluginRuntime
      ? ['--disable', 'plugins', '--disable', 'remote_plugin']
      : [];
    let effectiveMode: AgentCredentialMode | undefined;
    let env: Record<string, string> = {};
    let extraArgs = [...baseExtraArgs];
    let codexProxyActive = false;
    let codexBrowserUseAvailable = false;
    let codexBrowserUseVersion: string | undefined;
    let codexBrowserUseStartupTimeoutMs: number | undefined;
    let remoteCompactionProviderId: string | undefined;
    let cindyRemoteCompactionProviderId: string | undefined;
    let localCompactionProviderId: string | undefined;
    let defaultModelProviderId: string | undefined;
    let contextProviderModels: readonly string[] | undefined;
    let codexCustomProviderRoutes: CodexExtraSpawnConfig['codexCustomProviderRoutes'];
    let buildSessionMcpConfig: CodexExtraSpawnConfig['buildSessionMcpConfig'];
    let subagentModelFallback: string | undefined;
    let subagentRoute: CodexExtraSpawnConfig['subagentRoute'];
    let smartSubagentRoutes: CodexExtraSpawnConfig['smartSubagentRoutes'];
    let codexSubagentRoutingSignature: string | undefined;
    let codexOpenAiWebSocketsEnabled = true;
    let codexSubagentRoutingProfile: CodexExtraSpawnConfig['codexSubagentRoutingProfile'] = 'default';
    let hostRetirementCleanup: CodexExtraSpawnConfig['onHostRetired'];
    // Capture the owner/account reader before any asynchronous authentication work.
    const readAccountTokens = !remoteHostId && historyHome
      ? nativeSubscriptionAccount ? nativeSubscriptionAccount.readCodexTokens : this.deps.createCodexAuthTokenReader?.(providerId)
      : undefined;
    for (;;) {
      const upgradedToSuperset = spawnCredentialMode !== credentialMode;
      onSpawnCredentialModeResolved?.(spawnCredentialMode);
      nativeSubscriptionAccount?.assertCurrent();
      const authOptions = spawnCredentialMode || providerId || nativeSubscriptionAccount
        ? { credentialMode: spawnCredentialMode, ...(providerId ? { providerId } : {}), nativeSubscriptionAccount } : undefined;
      const state =
        spawnCredentialMode === 'gateway-key' && requestedGatewayState
          ? requestedGatewayState
          : await this.deps.auth.getState(authOptions);
      assertCurrentGeneration('auth');
      if (!state.authenticated) {
        throw new AgentNotAuthenticatedError('codex', `codex not authenticated: ${state.errorReason ?? 'no_credentials'}`);
      }
      effectiveMode =
        spawnCredentialMode ?? resolveEffectiveCredentialModeFromAuthSource(undefined, state.authSource);
      env = await buildCodexEnv(this.deps.auth, this.deps.runtimeConfig, authOptions);
      assertCurrentGeneration('env');

      extraArgs = [...baseExtraArgs];
      codexProxyActive = false;
      codexBrowserUseAvailable = false;
      codexBrowserUseVersion = undefined;
      codexBrowserUseStartupTimeoutMs = undefined;
      remoteCompactionProviderId = undefined;
      cindyRemoteCompactionProviderId = undefined;
      localCompactionProviderId = undefined;
      defaultModelProviderId = undefined;
      contextProviderModels = undefined;
      codexCustomProviderRoutes = undefined;
      buildSessionMcpConfig = undefined;
      subagentModelFallback = undefined;
      subagentRoute = undefined;
      smartSubagentRoutes = undefined;
      codexSubagentRoutingSignature = undefined;
      codexOpenAiWebSocketsEnabled = true;
      codexSubagentRoutingProfile = 'default';
      hostRetirementCleanup = undefined;
      if (this.deps.prepareCodexExtraSpawnConfig) {
        try {
          const cfg = await this.deps.prepareCodexExtraSpawnConfig(
            this.deps.mcpProviders ?? [],
            {
              remoteHostId,
              ...(providerId ? { providerId } : {}),
              ...(key.startsWith('local-account:') || nativeSubscriptionAccount ? { codexHome: env.CODEX_HOME } : {}),
              ...(!remoteHostId && historyHome ? { runtimeCodexHome: historyHome } : {}),
              // 受邀者任务的 app-server 与账号会话一样走按 host 分开的 proxy(鉴权注入方式冻结在这个 host 上)，
              // 不改写本机用户任务共用的 proxy 状态。
              ...(key.startsWith('local-account:') || nativeSubscriptionAccount || key.startsWith(LOCAL_GUEST_HOST_PREFIX) || deviceHostedGuestProviderId || localToolCatalog
                ? { accountHostKey: `${key}:${generation}` } : {}),
              credentialMode: spawnCredentialMode,
              ...(localAuthPolicy === 'isolated'
                ? { localAuthPolicy, hostScopeKey: `${key}:${generation}` }
                : {}),
              ...(spawnCredentialMode !== credentialMode
                ? { requestedCredentialMode: credentialMode }
                : {}),
              ...(hostPurpose ? { hostPurpose } : {}),
              ...(nativeStorageOnly ? { nativeStorageOnly } : {}),
              ...(hostPurpose === 'review' && customContextModel
                ? { customContextModel, customContextProviderId }
                : {}),
              ...(hostPurpose === 'custom-context'
                ? {
                    customContextModel,
                    customContextWindow,
                    customContextProviderId,
                    customContextHostKey: `${key}:${generation}`,
                  }
                : {}),
              ...(deviceHostedGuestProviderId ? {
                deviceHostedGuestProviderId: deviceHostedGuestProviderId === 'openai'
                  ? nativeSubscriptionAccount?.sharedProviderId ?? deviceHostedGuestProviderId
                  : deviceHostedGuestProviderId,
                deviceHostedGuestSessionId,
                deviceHostedGuestModelIds,
              } : {}),
            },
          );
          hostRetirementCleanup = cfg.onHostRetired;
          assertCurrentGeneration('spawn config');
          if (
            cfg.requiredSpawnCredentialMode
            && cfg.requiredSpawnCredentialMode !== spawnCredentialMode
          ) {
            this.deps.logger.info('codex createHost: host routing requires a compatible spawn credential mode', {
              key,
              requestedCredentialMode: credentialMode ?? 'fallback',
              previousSpawnCredentialMode: spawnCredentialMode ?? 'fallback',
              requiredSpawnCredentialMode: cfg.requiredSpawnCredentialMode,
            });
            await hostRetirementCleanup?.();
            hostRetirementCleanup = undefined;
            // 受邀者任务不换凭证形态(换了就不再是分享的那个供应商的凭证)。
            if (localAuthPolicy === 'isolated' || deviceHostedGuestProviderId) {
              throw Object.assign(new Error('Codex route requires official OAuth on an external-auth host'), { codexSpawnConfigFatal: true });
            }
            spawnCredentialMode = cfg.requiredSpawnCredentialMode;
            continue;
          }
          Object.assign(env, cfg.extraEnv);
          extraArgs = [
            ...baseExtraArgs,
            ...(deviceHostedGuestProviderId ? withoutCodexSpawnModelOverrides(cfg.extraArgs) : cfg.extraArgs),
          ];
          buildSessionMcpConfig = cfg.buildSessionMcpConfig;
          // 受邀者任务不接受任何子代理改道(子代理沿用会话模型，留在分享的供应商内)。
          subagentModelFallback = deviceHostedGuestProviderId ? undefined : cfg.subagentModelFallback;
          subagentRoute = deviceHostedGuestProviderId ? undefined : cfg.subagentRoute;
          smartSubagentRoutes = deviceHostedGuestProviderId ? undefined : cfg.smartSubagentRoutes;
          codexSubagentRoutingSignature = cfg.codexSubagentRoutingSignature;
          codexOpenAiWebSocketsEnabled = cfg.codexOpenAiWebSocketsEnabled !== false;
          codexSubagentRoutingProfile = cfg.codexSubagentRoutingProfile ?? 'default';
          codexProxyActive = cfg.codexProxyActive === true && !remoteHostId;
          defaultModelProviderId = codexProxyActive ? cfg.codexDefaultModelProviderId : undefined;
          // Remote daemons own their browser companion and its CODEX_HOME;
          // preserve the host-provided availability snapshot instead of
          // forcing every remote target into the local fail-closed state.
          codexBrowserUseAvailable = cfg.codexBrowserUseAvailable === true;
          codexBrowserUseVersion = cfg.codexBrowserUseVersion;
          codexBrowserUseStartupTimeoutMs = cfg.codexBrowserUseStartupTimeoutMs;
          // OpenAI 身份 provider 依赖 loopback proxy 路由订阅直连;proxy 不可用
          // (退化直连网关)时不得下发,否则远端压缩请求会打到不支持它的上游。
          if (codexProxyActive && cfg.codexRemoteCompactionProviderId) {
            remoteCompactionProviderId = cfg.codexRemoteCompactionProviderId;
          }
          if (codexProxyActive && cfg.codexCindyRemoteCompactionProviderId) {
            cindyRemoteCompactionProviderId = cfg.codexCindyRemoteCompactionProviderId;
            localCompactionProviderId = cfg.codexLocalCompactionProviderId;
          }
          contextProviderModels = cfg.contextProviderModels;
          if (codexProxyActive && cfg.codexCustomProviderRoutes?.length) {
            codexCustomProviderRoutes = cfg.codexCustomProviderRoutes;
          }
          this.deps.logger.info('codex MCP bridge ready', {
            providers: this.deps.mcpProviders?.length ?? 0,
            extraArgsCount: extraArgs.length,
            codexProxyActive,
          });
        } catch (e) {
          await hostRetirementCleanup?.();
          hostRetirementCleanup = undefined;
          if (e instanceof CodexRouteSelectionChangedError) throw e;
          const isFatalSpawnConfigError =
            (typeof e === 'object' && e !== null &&
              (e as { codexSpawnConfigFatal?: unknown }).codexSpawnConfigFatal === true);
          if (isFatalSpawnConfigError && upgradedToSuperset) {
            this.deps.logger.warn('codex createHost: superset spawn hit fatal proxy error; downgrading to gateway-key spawn', {
              key,
              message: (e as Error).message,
            });
            spawnCredentialMode = credentialMode;
            continue;
          }
          this.deps.logger.error(
            isFatalSpawnConfigError
              ? 'codex MCP bridge prep failed with fatal spawn config error'
              : 'codex MCP bridge prep failed, continuing without lizi MCP',
            { message: (e as Error).message },
          );
          if (isFatalSpawnConfigError) throw e;
        }
      }
      if (upgradedToSuperset && !codexProxyActive) {
        this.deps.logger.warn('codex createHost: superset spawn lacks loopback proxy; downgrading to gateway-key spawn', { key });
        await hostRetirementCleanup?.();
        hostRetirementCleanup = undefined;
        spawnCredentialMode = credentialMode;
        continue;
      }
      break;
    }
    if (!remoteHostId && sqliteHome) extraArgs.push('-c', `sqlite_home=${JSON.stringify(sqliteHome)}`);
    if (localToolCatalog) extraArgs.push('-c', `model_catalog_json=${JSON.stringify(localToolCatalog)}`);
    let externalAuth: CodexExternalAuth | undefined;
    const requireEphemeralAuth = !remoteHostId && (localAuthPolicy === 'isolated'
      || (!!historyHome && path.resolve(historyHome) !== path.resolve(env.CODEX_HOME ?? '')));
    if (!remoteHostId && hostPurpose === 'control-plane' && effectiveMode === 'oauth-bearer' && env.CODEX_HOME) {
      // Managed refresh must read the selected account's file, not an inherited identity.
      env = useCodexHistoryHome(env, env.CODEX_HOME);
    }
    if (requireEphemeralAuth) {
      // Extra spawn configuration above intentionally uses the TARGET credential
      // home (proxy auth, model catalogs and account controls). Only the native
      // runtime uses the canonical history home, including lineage/writer locks.
      env = useCodexHistoryHome(env, historyHome ?? env.CODEX_HOME);
      extraArgs.push('-c', 'cli_auth_credentials_store="ephemeral"');
      if (effectiveMode === 'oauth-bearer') {
        if (!readAccountTokens) {
          await hostRetirementCleanup?.();
          throw new Error('Codex account authentication bridge is unavailable');
        }
        externalAuth = {
          readTokens: async (refresh, staleAccessToken) => {
            assertCurrentGeneration('external authentication');
            // Validate scope before opening a native credential control-plane host.
            let tokens = await readAccountTokens();
            assertCurrentGeneration('external authentication scope');
            if (refresh && tokens.accessToken === staleAccessToken) {
              if (nativeSubscriptionAccount?.readCodexTokens) {
                tokens = await nativeSubscriptionAccount.readCodexTokens(true);
              } else {
                await this.withStartedAccountHost(providerId, async (accountHost) => {
                  assertCurrentGeneration('account token refresh');
                  await accountHost.request('account/read', { refreshToken: true }, { timeoutMs: 8_000 });
                }, 8_000);
                tokens = await readAccountTokens();
              }
            }
            assertCurrentGeneration('external authentication result');
            return tokens;
          },
        };
      }
    }
    const prepareCatalog = this.deps.prepareCodexNativeRequestCatalog;
    const prepareNativeRequestCatalog = !remoteHostId && !nativeStorageOnly
      && (!hostPurpose || hostPurpose === 'custom-context') && env.CODEX_HOME && prepareCatalog
      ? () => prepareCatalog(env.CODEX_HOME, extraArgs)
      : undefined;
    if (baseExtraArgs.length > 0) {
      this.deps.logger.info('Codex plugin runtime disabled for local app-server', {
        plugins: false,
        remotePlugin: false,
      });
    }
    try {
      assertCurrentGeneration('transport');
    } catch (error) {
      await hostRetirementCleanup?.();
      hostRetirementCleanup = undefined;
      throw error;
    }

    // 选 transport: 本地 → StdioTransport (spawn codex app-server)
    //               远端 → host 注入的 getRemoteCodexTransport (SSH+daemon+proxy+ws)
    // 注意: 远端路径下 env/extraArgs/buildCodexEnv 不参与 — 远端 daemon 由远端
    // isolated CODEX_HOME 的配置驱动, 我们走 daemon control socket 拿到的协议
    // channel, 不在本地起进程, 所以本地的 env / -c overrides 没有意义。MCP 桥接
    // 改由 desktop 侧在 session start 前置完成 (remote-ssh/codex-remote-mcp.ts):
    // 往远端 config.toml 写 mcp_servers 段, daemon 经 SSH remote-forward 直连
    // 本机 HTTP bridge, tool call 按 params._meta.threadId 路由(与本地一致)。
    let createTransport: (modelProvider?: string, catalogArgs?: string[]) => import('./app-server/transport.js').Transport;
    if (remoteHostId) {
      if (!this.deps.getRemoteCodexTransport) {
        throw new Error(
          `codex remote session requested (remoteHostId=${remoteHostId}) but host did not provide getRemoteCodexTransport`,
        );
      }
      const provider = this.deps.getRemoteCodexTransport;
      createTransport = () => provider(remoteHostId);
    } else {
      const binaryPath = this.deps.binaryPath;
      createTransport = (modelProvider, catalogArgs = extraArgs) => createStdioTransport({
        binaryPath,
        env,
        extraArgs: modelProvider
          ? [...catalogArgs, '-c', `model_provider=${JSON.stringify(modelProvider)}`]
          : catalogArgs,
        // 必须把注销函数交回 transport：进程退出后登记要随之移除，
        // 退出回收（codex-tool-tree-reaper）据此认领 PID，残留登记遇 PID 复用会误杀。
        onProcessSpawned: (pid, child) => this.deps.registerLocalCodexAppServerProcess?.({
          pid, child,
          role:
            hostPurpose === 'control-plane'
              ? 'control-plane-service'
              : 'task-host',
        }),
      });
    }

    const host = new AppServerHost({
      createTransport,
      prepareNativeRequestCatalog,
      supportsModelProviderSelection: codexProxyActive && !remoteHostId,
      defaultModelProviderId,
      externalAuth,
      requireEphemeralAuth,
      logger: this.deps.logger,
      // 自报名只进 codex app-server 的 userAgent 展示串,无门控消费
      // (2026-07-17 随品牌翻转改 cindy;上游 gating 走 originator,与此无关)。
      clientInfo: { name: 'cindy', version: '0.0.0' },
      codexProxyActive,
      codexBrowserUseAvailable,
      codexBrowserUseVersion,
      codexBrowserUseStartupTimeoutMs,
      remoteCompactionProviderId,
      cindyRemoteCompactionProviderId,
      localCompactionProviderId,
      contextProviderModels,
      codexCustomProviderRoutes,
      buildSessionMcpConfig,
      subagentModelFallback,
      subagentRoute,
      smartSubagentRoutes,
      codexSubagentRoutingSignature,
      getSubagentIdentity: (childThreadId) =>
        this.deps.getCodexSubagentIdentity?.({ childThreadId }),
      codexOpenAiWebSocketsEnabled,
      codexSubagentRoutingProfile,
      onRetired: hostRetirementCleanup,
      // app-server 对失败 RPC 返回 cloudRequirements + Auth/relogin 结构化错误时,当前 host
      // 持有的 token 已不可用。stderr 与工具输出只做诊断,绝不驱动鉴权状态。保留 host 只会
      // 持续撞鉴权失败; auth.invalidate 会触发 logout + 通知 UI 重登。延后到 microtask
      // 防止在 JSON-RPC response 分发回调里同步收割自己。远端也走同一结构化协议路径。
      onAuthInvalidated: (reason) => {
        const usesLocalAuth = !remoteHostId && !nativeSubscriptionAccount && localAuthPolicy !== 'isolated';
        this.deps.logger.warn('codex auth invalidated', {
          reason,
          key,
          localAuthWillEnterUnprovenRecovery: usesLocalAuth,
        });
        Promise.resolve()
          .then(async () => {
            // A delayed response from a retired child cannot invalidate a replacement host.
            // This is a host identity fence, not a claim about the child's credential bytes.
            if (this.hosts.get(key) !== host || this.hostGenerations.get(key) !== generation) return;
            if (usesLocalAuth) {
              try {
                // The app-server protocol does not expose which auth.json generation the child
                // loaded. Parent-side snapshots before spawn, after initialize, or per request can
                // all race that read, so they cannot authorize credential deletion or logout.
                await this.deps.auth.invalidate?.(reason, {
                  providerId,
                  credentialAttribution: 'unproven',
                });
              } catch (e) {
                this.deps.logger.error('auth.invalidate threw', { message: (e as Error).message });
              }
            }
            // 防御兜底: 只收掉报错的 host key。远端 daemon 的 auth 失效不应该扩散到
            // local host 或其它 remote host,否则无关会话会绕过 Session.close 变 stale。
            try {
              await this.retireHostKey(key, `CodexAgent auth invalidated: ${reason}`, {
                failIfActive: false,
                logPrefix: 'codex auth invalidated',
                expectedHost: host,
                expectedGeneration: generation,
              });
            } catch { /* no-op */ }
          })
          .catch(() => undefined);
      },
    });
    try {
      assertCurrentGeneration('registration');
    } catch (error) {
      await host.retire('CodexAgent host creation superseded');
      throw error;
    }
    const seq = (this.createHostSeqByKey.get(key) ?? 0) + 1;
    this.createHostSeqByKey.set(key, seq);
    // 诊断日志: 正常每次 dispose 之间 seq 只应该出现一次。出现 seq>=2 或 hadHost=true
    // = in-flight 去重失效, 多个 codex app-server 子进程被 spawn, 前面的会变孤儿。
    // 放在鉴权/前置准备与代次校验之后登记，避免前置失败重试污染计数并误报 ERROR。
    const hadHost = this.hosts.has(key);
    const abnormal = seq > 1 || hadHost;
    const level = abnormal ? 'error' : 'info';
    this.deps.logger[level]('codex createHost: spawning app-server', {
      seq,
      hadHost,
      key,
      credentialMode: credentialMode ?? 'fallback',
      generation,
    });
    this.hosts.set(key, host);
    if (nativeSubscriptionAccount) this.subscriptionAccountHosts.add(host);
    // 登记超集归一化后的实际 spawn 形态,供后续复用仲裁。
    this.hostCredentialModes.set(key, spawnCredentialMode);
    this.hostEffectiveCredentialModes.set(key, effectiveMode);
    return host;
  }

  /**
   * Phase 4: oneShot 也走 host (临时 thread, 跑完 release subscription, server 端 thread state
   * 自然 GC)。不再依赖 @openai/codex-sdk。
   *
   * 用 tmpdir + sandbox readOnly + approvalPolicy never (起标题不能弹审批)。
   *
   * 模型: 调用方传了 `opts.model` 就用它; 没传则 thread/start 不带 model, 由 app-server
   * 按当前账号与配置选默认模型。这里不写死型号 —— 写死的型号一旦在上游下线, 所有不带
   * model 的兜底调用会一起失败。实际选中的模型从 thread/start 响应读回, 交给第二次
   * `beforeDispatch`, 让宿主能在 prompt 发出前按具体模型做停用裁决。
   *
   * 失败语义: 跟 claude-code/oneShot 对齐, 抛 OneShotError (timeout/malformed),
   * 调用方按 reason 决定 catch/swallow。OneShotOptions 中 maxTokens 字段当前忽略
   * (Codex host 协议没暴露 max_tokens), signal 接通。
   */
  async oneShot(prompt: string, opts?: OneShotOptions): Promise<string> {
    const log = this.deps.logger.child('codex/oneShot');
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const developerInstructions = [opts?.systemPrompt, opts?.responseInstructions]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n');
    // OneShotOptions.maxTokens 在 Codex 协议层就没暴露 (protocol.ts ThreadStartParams /
    // TurnStartParams 都没 max_tokens 字段) —— 静默忽略, 但调用方传了就 warn 一下,
    // 避免未来加新 oneShot 场景时 "我设了上限怎么没生效" 的隐性 bug。
    // (注意: 即使塞进 ThreadStartParams.config, ChatGPT 订阅的
    // chatgpt.com/backend-api/codex 端点对 max_output_tokens 也直接 400,
    // 见 anthropic-responses-bridge/src/translate-request.ts:290 —— 这条路由
    // 上游就拒绝该参数, 不是协议层漏字段那么简单。)
    if (opts?.maxTokens !== undefined) {
      log.warn(`maxTokens=${opts.maxTokens} ignored — Codex host protocol does not expose max_tokens`);
    }
    let releaseHost: (() => void) | undefined;
    let subscription: ThreadSubscription | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let observedUsage: Parameters<NonNullable<OneShotOptions['onUsage']>>[0] | undefined;
    try {
      const leased = await this.acquireHostOperation(() => this.getUtilityHost());
      releaseHost = leased.release;
      const { host } = leased;
      await host.ensureStarted();

      // Host startup can await credential discovery and process readiness. The
      // caller may have been replaced during that window, so perform the final
      // ownership/configuration check immediately before the real thread/start
      // dispatch. A rejected guard must not create a thread for the old owner.
      if (opts?.beforeDispatch && !(await opts.beforeDispatch())) {
        throw new OneShotError('network', 'Codex oneShot dispatch guard rejected');
      }

      // 创建临时 thread (跟主 session 共享 server 但 thread state 隔离)
      const startResp = await host.request<ThreadStartResponse>(Method.ThreadStart, {
        cwd: os.tmpdir(),
        ...(opts?.model ? { model: opts.model } : {}),
        approvalPolicy: 'never',
        sandbox: 'read-only', // kebab-case (v2.rs SandboxMode)
        // Auxiliary title/summary calls must not start a native Goal loop either.
        config: { 'features.goals': false },
        ...(developerInstructions ? { developerInstructions } : {}),
      } as ThreadStartParams);
      const threadId = startResp.thread.id;
      const dispatchModel = typeof startResp.model === 'string' && startResp.model
        ? startResp.model
        : opts?.model;

      // Keep the final text but settle on turn completion so later usage is not lost.
      type OneShotResult = { kind: 'text'; text: string } | { kind: 'empty' } | { kind: 'error'; message: string };
      let resolve: (r: OneShotResult) => void = () => {};
      const result = new Promise<OneShotResult>((res) => {
        resolve = res;
      });
      let currentTurnId: string | null = null;
      let resolved = false;
      let responseText: string | undefined;

      subscription = host.subscribeThread(threadId, {
        turnStarted: (params) => {
          currentTurnId = params.turn.id;
        },
        itemCompleted: (params) => {
          if (resolved) return;
          const item = params.item as { type?: string; text?: string };
          if (item.type === 'agentMessage' && typeof item.text === 'string') {
            responseText = item.text.trim();
          }
        },
        tokenUsageUpdated: params => {
          const usage = params.tokenUsage?.total;
          if (!usage) return;
          observedUsage = {
            model: dispatchModel,
            inputTokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens),
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cachedInputTokens,
          };
        },
        turnCompleted: () => {
          if (!resolved) {
            resolved = true;
            resolve(responseText === undefined ? { kind: 'empty' } : { kind: 'text', text: responseText });
          }
        },
        error: (params) => {
          if (resolved) return;
          // willRetry=true 是 codex server 可自愈的暂时错误(transient blip /
          // "Reconnecting... N/5"),server 会自动重连重试,不应中断 turn — 与主
          // 会话 error handler、translator 及 protocol.ts ErrorNotification 注释
          // 一致。忽略它,继续等 agentMessage / turnCompleted / 自家超时,否则像
          // 起标题这种短任务会被一次上游抖动直接打成 OneShotError。
          if (params.willRetry === true) {
            log.debug('oneShot transient error (will retry), ignored', {
              message: params.error?.message,
            });
            return;
          }
          resolved = true;
          log.warn('oneShot error notification', { message: params.error?.message });
          resolve({ kind: 'error', message: params.error?.message ?? 'unknown codex error' });
        },
      });

      // thread/start 创建了临时 thread 后,到 turn/start 之间仍可能发生 owner 切换。
      // 再次复核并在拒绝时释放订阅,避免把旧 owner 的 prompt 发进已创建的 thread。
      if (opts?.beforeDispatch && !(await opts.beforeDispatch(dispatchModel ? { model: dispatchModel } : undefined))) {
        const pendingSubscription = subscription;
        subscription = null;
        try {
          await pendingSubscription?.release();
        } catch (releaseError) {
          log.warn('oneShot dispatch guard rejected; failed to release temporary thread', {
            error: releaseError instanceof Error ? releaseError.message : String(releaseError),
          });
        }
        throw new OneShotError('network', 'Codex oneShot dispatch guard rejected before turn/start');
      }

      await host.request(Method.TurnStart, {
        threadId,
        input: [{ type: 'text', text: prompt }],
      } as TurnStartParams);

      // 自家超时 sentinel (kind 'timeout'), 走外部 signal 也走同一通道
      const timeoutP = new Promise<OneShotResult>((res) => {
        timer = setTimeout(() => res({ kind: 'error', message: '__TIMEOUT__' }), timeoutMs);
        onAbort = () => res({ kind: 'error', message: '__ABORTED__' });
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
        if (opts?.signal?.aborted) onAbort();
      });
      const r = await Promise.race([result, timeoutP]);

      // On failure/timeout, stop the temporary turn instead of leaving it generating.
      if (r.kind === 'error' && currentTurnId) {
        host.request(Method.TurnInterrupt, { threadId, turnId: currentTurnId }).catch(() => undefined);
      }

      if (r.kind === 'text') {
        if (!r.text) throw new OneShotError('malformed', 'Empty agentMessage from codex');
        return r.text;
      }
      if (r.kind === 'empty') {
        throw new OneShotError('malformed', 'Codex turn completed without agentMessage');
      }
      // r.kind === 'error'
      if (r.message === '__TIMEOUT__') {
        throw new OneShotError('timeout', `Codex oneShot timed out after ${timeoutMs}ms`);
      }
      if (r.message === '__ABORTED__') {
        // 外部 abort 不归类成 OneShotError (跟 claude 端一致)。Claude 端走 SDK 抛 web 标准
        // AbortError (DOMException), 这里手动 abort 也用同款类型, 让调用方一律靠
        // err.name === 'AbortError' 或 signal.aborted 判断, 不用区分 agent。
        throw new DOMException('aborted', 'AbortError');
      }
      throw new OneShotError('malformed', `Codex error: ${r.message}`);
    } catch (err) {
      if (err instanceof OneShotError) {
        log.error('oneShot failed', { reason: err.reason, error: err.message });
        throw err;
      }
      log.error('oneShot failed', { error: String(err) });
      // 网络/host 启动等未分类失败统一归 'network' (跟 claude 端 mapAnthropicError 一致)
      throw new OneShotError('network', err instanceof Error ? err.message : String(err));
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) opts?.signal?.removeEventListener('abort', onAbort);
      try {
        // Even a failed unsubscribe must not discard already observed token facts.
        try { await subscription?.release(); } catch { /* best effort cleanup */ }
        try { if (observedUsage) await opts?.onUsage?.(observedUsage); }
        catch { log.warn('oneShot usage observer failed'); }
      } finally {
        releaseHost?.();
      }
    }
  }

  async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
    if (opts.vendorOptions?._cindyRequireNativeResume === true && opts.resumeSessionId
      && !isLikelyValidThreadId(opts.resumeSessionId)) {
      throw new AgentStartupStoppedError(new Error('Native history requires a valid Codex thread id'));
    }
    const signal = this.routeResolutionAbort.signal;
    let retriedResume = false;
    for (let attempt = 0; ; attempt++) {
      const startup = {
        signal, threadDispatched: false, retriedResume,
        cleanup: undefined as (() => Promise<void>) | undefined,
        cancelMemoryPrep: undefined as (() => Promise<void>) | undefined,
        threadCleanup: undefined as (() => Promise<boolean>) | undefined,
        whenThreadReleased: undefined as (() => Promise<void>) | undefined,
        customContext: undefined as (() => Promise<void>) | undefined,
      };
      try {
        signal.throwIfAborted();
        return await this.startSessionInternal(opts, (cleanup) => {
          startup.customContext = cleanup ?? undefined;
        }, startup);
      } catch (error) {
        await startup.cancelMemoryPrep?.();
        const retryCleanup = async (): Promise<void> => {
          if (startup.customContext) {
            try { await startup.threadCleanup?.(); }
            catch { /* Strict isolated retirement below must still be retried. */ }
            await startup.customContext();
            return;
          }
          const released = await startup.threadCleanup?.();
          if (!released) await startup.whenThreadReleased?.();
        };
        let resourcesReleased = false;
        let threadCleanupError: unknown;
        try { resourcesReleased = await startup.threadCleanup?.() ?? false; }
        catch (cleanupError) { threadCleanupError = cleanupError; }
        if (!startup.threadDispatched
          && (error instanceof CodexRouteSelectionChangedError || error instanceof CodexNativeInitializationStoppedError || signal.aborted)) {
          // No thread was submitted. Release this startup's lease and retire only
          // an unused host; another live handle's process belongs to that handle.
          await startup.cleanup?.();
          if (!signal.aborted && error instanceof CodexRouteSelectionChangedError && error.retryable && attempt < 7) continue;
          throw new AgentStartupStoppedError(signal.aborted ? signal.reason : error);
        }
        if (startup.customContext) {
          try { await startup.customContext(); }
          catch (cleanupError) {
            if (!startup.whenThreadReleased) throw cleanupError;
            throw new AgentStartupCleanupPendingError(cleanupError instanceof Error ? cleanupError.message : 'Codex isolated startup cleanup remains unconfirmed', {
              cause: error, whenStopped: startup.whenThreadReleased(), retryCleanup,
            });
          }
          if (!retriedResume && !signal.aborted && error instanceof LocalResumeTimeoutError) {
            // Strict cleanup above confirmed that the old writer has exited.
            retriedResume = true;
            continue;
          }
          // Retirement of this isolated local host proves the failed startup
          // cannot keep using its workdir. Propagate that proof to Maker so its
          // onStartFailed hook releases the directory lease.
          if (!opts.remoteHostId) throw new AgentStartupStoppedError(error);
        }
        if (threadCleanupError && startup.whenThreadReleased) {
          throw new AgentStartupCleanupPendingError('Codex startup failed and task cleanup remains unconfirmed', {
            cause: error, whenStopped: startup.whenThreadReleased(), retryCleanup,
          });
        }
        if (resourcesReleased) throw new AgentStartupResourcesReleasedError(error);
        throw error;
      }
    }
  }

  private async startSessionInternal(
    opts: StartSessionOptions,
    registerFailedCustomContextStartupCleanup: (cleanup: (() => Promise<void>) | null) => void,
    startup: { signal: AbortSignal; threadDispatched: boolean; retriedResume: boolean; cleanup?: () => Promise<void>;
      cancelMemoryPrep?: () => Promise<void>;
      threadCleanup?: () => Promise<boolean>; whenThreadReleased?: () => Promise<void>; customContext?: () => Promise<void> },
  ): Promise<AgentSessionHandle> {
    // scope 带完整 s:<sessionId> 前缀 → host logger 落盘时提取 business sessionId,
    // 路由到 sessions/<id>/<date>.ndjson (logger.ts extractSessionId / sessionAgentSlot)。
    const sid = opts.sessionId ?? '';
    const log = this.deps.logger.child(sid ? `s:${sid}/codex` : 'codex');
    const reviewMode = opts.reviewMode === true;
    const hardReadOnly = reviewMode || opts.readOnlyTools === true;
    if (opts.readOnlyTools && (opts.remoteHostId || opts.deviceHosted)) {
      throw new AgentStartupStoppedError(new Error('Read-only project access requires a local Codex runtime'));
    }
    // 设备托管：Codex 在本机运行(本机的登录与供应商)，项目、文件与命令在任务所在电脑上。
    // 那台电脑经隧道提供 Codex 原生的 exec-server 环境，命令、读写与补丁都在那里执行；
    // Cindy 工具也经隧道。opts.workingDir 是本机影子目录。
    const hosted = opts.deviceHosted && !opts.remoteHostId && !reviewMode ? opts.deviceHosted : undefined;
    const hostedEnvironmentId = hosted ? `cindy-device-${randomUUID()}` : undefined;
    // 受邀者(另一个账号)：本机用户的插件、技能、MCP、hooks、connectors、记忆与全局说明不进入会话。
    const hostedGuest = hosted?.guest === true;
    const nativeRecovery = !reviewMode && !opts.remoteHostId && !opts.deviceHosted && sid
      ? this.deps.nativeRecoveryObserver?.(sid)
      : undefined;
    // 受邀者只能用分享给它的那一个供应商(启动来源就是它)：app-server 不升格、不开智能子代理调配，
    // 自定义供应商路由与按模型分流也只留它(见 prepareCodexExtraSpawnConfig 的 deviceHostedGuestProviderId)。
    const guestProviderId = hostedGuest ? hosted?.guestProvider?.providerId : undefined;
    // Input handoff askpass for this owner's own local tasks. The app-server is
    // shared, so the variables reach this thread's commands through its config.
    const taskShellEnvConfig = Object.fromEntries(Object.entries(
      !opts.remoteHostId && !hosted && !reviewMode && sid
        ? this.deps.runtimeConfig.taskShellEnv?.({ sessionId: sid }) ?? {}
        : {},
    ).map(([name, value]) => [`shell_environment_policy.set.${name}`, value]));
    if (hostedGuest && (!guestProviderId || guestProviderId !== opts.providerId)) {
      throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] this provider is not allowed for remote use on this computer');
    }
    // 受邀者必须有自己的 CODEX_HOME：只有独占的 app-server 才能按受邀者收窄供应商与子代理路由，
    // 与本机用户任务共用的 app-server 带着本机用户的登录与调配设置。
    if (hostedGuest && !hosted?.guestHome) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] Cannot start Codex for a shared user without its own Codex home on this computer.');
    }
    /** 受邀者能用的技能：Codex 自带的，以及受邀者带来的(会话目录内)。 */
    const guestSkillAllowed = hosted && hostedGuest
      ? (() => {
        const guestRoot = deviceHostedGuestSessionRoot(hosted, opts.workingDir);
        return (skillPath: string, scope?: SkillMetadata['scope']): boolean =>
          scope === 'system' || isInsideDeviceHostedRoot(skillPath, guestRoot);
      })()
      : undefined;
    const botSkillGrants = !opts.remoteHostId && !reviewMode
      ? snapshotManagedSkillGrants(isolatedBotProfile(opts.botRuntimeProfile)?.skillPolicy) : undefined;
    let refreshedBotSkillConfig: Record<string, unknown> | undefined;
    if (reviewMode && opts.remoteHostId) {
      throw new Error('Cindy Review currently supports local Codex sessions only');
    }

    log.info('startSession', {
      model: opts.model,
      providerId: opts.providerId ?? null,
      effort: opts.effort ?? 'default',
      fastMode: opts.fastMode ?? 'default',
      workDir: opts.workingDir,
      resume: opts.resumeSessionId ?? 'new',
      remoteHostId: opts.remoteHostId ?? null,
      reviewMode,
      mcpProvidersCount: this.deps.mcpProviders?.length ?? 0,
    });

    // ── Maker Memory: 启动时预拉 MEMORY.md 索引 + 写入规范段 ────────────────
    // thread/start 仍把 developerInstructions 写入新 thread; thread/resume 在普通非 proxy
    // 路径只在 host 明确告知历史未含产品 prompt 时补发一次,避免常规 resume 重复堆积。
    // WS 与 teammate thread 恢复时始终携带当前值:Codex 的 SessionMeta 不持久化该字段,冷恢复若只
    // 依赖历史里的旧 developer message,后续 compact 重建 canonical context 时会丢产品
    // prompt。Codex 0.145 对仍在内存中的 loaded thread 会忽略 resume override,且冷恢复
    // 首轮的 steady-state diff 不补一条发生变化的 plain developer_instructions；正常
    // resume 沿用同一份文本时历史里已有它,compact 也会从当前 cold-resume 配置重建。
    // proxy active 时两条路径都用同一份构建结果登记到 registry。跟 userPrompt 同语义 — 启动时快照,跨 session 不实时同步。
    let makerMemoryRules = '';
    let makerMemoryIndex = '';
    let memoryFlushController: MemoryFlushController | null = null;
    // opts.makerMemoryEnabled 优先 (per-session, renderer 透传); fallback 到 runtimeConfig。
    const makerMemoryFlag = reviewMode
      ? false
      : opts.makerMemoryEnabled ?? this.deps.runtimeConfig.makerMemoryEnabled ?? false;
    const makerMemory = this.deps.makerMemory;
    const makerMemoryEnabled = makerMemoryFlag === true && !!makerMemory;
    // A memory override is only meaningful when this host actually bridged the
    // cindy_memory server; a bare entry makes Codex reject the thread.
    const memoryBridgeAvailable = (this.deps.mcpProviders ?? [])
      .some((provider) => provider.name === 'cindy_memory');
    // SSH remote 的 workingDir 是远端路径 — store 定位统一经 scope key;
    // 本地会话额外做 git worktree 归一化 (#2379)。已注入的 makerMemoryScopeKey
    // (含 bot:) 原样透传。Maker Memory 关闭时跳过 git 探测 (Codex #2399 P1):
    // 解析结果本就不会被用, 失败还能空耗 3s timeout。
    // 提前发起异步加载但不阻塞 getSessionHost()/ensureStarted，把 Windows 上的
    // git rev-parse 与 MEMORY.md 读盘与 codex app-server 冷启动并行重叠，到拼装
    // developerInstructions / thread/start 前再汇合。
    let memoryScopeKey = opts.makerMemoryScopeKey ?? opts.workingDir;
    const memoryPrepAbort = new AbortController();
    const abortMemoryPrep = () => {
      if (!memoryPrepAbort.signal.aborted) memoryPrepAbort.abort();
    };
    let scopeProbePromise: Promise<unknown> | null = null;
    startup.cancelMemoryPrep = async () => {
      abortMemoryPrep();
      // Wait for any in-flight git scope probe to exit after abort before
      // startSession() returns to Maker, so Windows worktree cleanup cannot
      // race with `git -C <workdir>` still holding the directory handle.
      if (scopeProbePromise) {
        await scopeProbePromise.catch(() => undefined);
      }
    };
    let memoryPrepPromise: Promise<{
      scopeKey: string;
      rules: string;
      index: string;
      flushController: MemoryFlushController | null;
    }> | null = null;
    if (makerMemoryEnabled && makerMemory) {
      if (startup.signal.aborted) {
        abortMemoryPrep();
      } else {
        startup.signal.addEventListener('abort', abortMemoryPrep, { once: true });
      }
      const prepPromise = (async () => {
        let scopeKey = opts.makerMemoryScopeKey ?? opts.workingDir;
        if (!opts.makerMemoryScopeKey) {
          const probe = this.resolveMemoryScopeKeyForStart(
            opts.workingDir,
            opts.remoteHostId,
            memoryPrepAbort.signal,
          );
          scopeProbePromise = probe;
          try {
            scopeKey = await probe;
          } catch (e) {
            log.warn('maker memory scope resolution failed at session start (falling back to workdir)', {
              error: String(e),
            });
          } finally {
            if (scopeProbePromise === probe) scopeProbePromise = null;
          }
        }
        // Abort before touching MakerMemoryManager if startup already failed or
        // CodexAgent.dispose() cancelled this startup, so Maker.shutdown() cannot
        // race with a late SQLite store open after MakerMemoryManager.dispose().
        if (memoryPrepAbort.signal.aborted || startup.signal.aborted) {
          return { scopeKey, rules: '', index: '', flushController: null };
        }
        // This per-session injection flag must not mutate the shared manager.
        // 设备托管：记忆在任务所在电脑上，只用随启动选项带来的快照，不打开本机记忆库。
        try {
          const memoryContext = await loadMemoryContext({
            manager: makerMemory, scopeKey, hosted: !!hosted,
            snapshot: opts.makerMemoryIndexSnapshot, projectDirectory: opts.makerMemoryProjectDir,
          });
          const flushController = new MemoryFlushController({
            logger: log.child('memory-flush'),
            workdir: scopeKey,
            agentKind: 'codex',
          });
          log.debug('maker memory loaded for session', {
            rulesBytes: memoryContext.rules.length,
            indexBytes: memoryContext.index.length,
          });
          return {
            scopeKey,
            rules: memoryContext.rules,
            index: memoryContext.index,
            flushController,
          };
        } catch (e) {
          log.warn('maker memory load failed at session start (skipping injection)', {
            error: String(e),
          });
          return { scopeKey, rules: '', index: '', flushController: null };
        }
      })();
      this.inFlightMemoryPreps.add(prepPromise);
      void prepPromise.finally(() => {
        startup.signal.removeEventListener('abort', abortMemoryPrep);
        this.inFlightMemoryPreps.delete(prepPromise);
      });
      memoryPrepPromise = prepPromise;
    }

    const eventQueue: AsyncQueue<AgentEvent> = createAsyncQueue<AgentEvent>();
    // Reviewer context only: the agent's public text and tool calls, in the order the user sees them.
    const autoReviewAgentText = createAutoReviewAgentTextTracker();
    {
      const push = eventQueue.push.bind(eventQueue);
      eventQueue.push = (event) => {
        // Only events the queue accepted count: a refused (ended-queue) event never reaches the user.
        const accepted = push(event);
        if (accepted) autoReviewAgentText.observe(event);
        return accepted;
      };
    }
    const usageTracker = new UsageTracker();
    const translatorRt: CodexRuntimeState = newCodexRuntimeState();
    const recordRejectedContext = (reason: unknown, message: unknown): boolean => {
      if (reason !== CONTEXT_OVERFLOW_REASON || typeof message !== 'string') return false;
      const measured = llamaContextSizeRejection(message);
      if (!measured) return false;
      usageTracker.markContextOverflow(measured);
      return true;
    };
    const liveUsageSnapshot = () => {
      const speed = codexSpeedSnapshot(translatorRt);
      return attachLiveGeneration({ ...usageTracker.snapshot(), requestUsage: usageTracker.getRequestMetering() }, {
        tokenSpeed: speed,
        // Legacy clients use these fields: they must share the speed snapshot's
        // measured numerator/denominator, never the billing ledger's lifetime.
        outputTokens: speed?.tokens ?? translatorRt.generationOutputTokens,
        durationMs: speed?.elapsedMs ?? 0,
        openStartedAt: translatorRt.generationStartedAt,
        reliable: speed !== undefined,
      });
    };
    /**
     * 本 turn 用于**目录查找**的模型 id, 在构造 turnParams 时快照(取 mutableCatalogModel,
     * 不是送上游的 wire 值 —— 见该变量注释)。
     *
     * 不能在 usage 事件里读 mutableModel: setModel 虽然文档写「下一 turn 才生效」,
     * 赋值却是**即时**的, 于是活跃 turn 期间切模型会让这一 turn 还在产出的用量
     * 按**下一个**模型的目录窗口收敛。turn 结束后不清空 —— 迟到的 usage 事件
     * 归属的仍是它那一 turn 的模型。
     */
    let activeTurnModel: string | undefined = opts.model;
    let activeTurnWireModel: string | undefined = opts.model;
    let activeTurnContextLimit = this.deps.resolveModelContextLimit?.(opts.providerId, opts.model) ?? null;
    let activeTurnCompactionPct = this.deps.resolveModelCompactionPct?.(opts.providerId, opts.model) ?? 90;
    /**
     * 任务级工作上下文预算（tokens）：host 已按目录上限与模型级上限收敛。
     * 优先于模型级上限/目录默认；host 在预算变化时直接触发重建，不走热切。
     */
    let mutableContextWindowBudget: number | null =
      typeof opts.contextWindowBudget === 'number' && Number.isSafeInteger(opts.contextWindowBudget)
      && opts.contextWindowBudget > 0
        ? opts.contextWindowBudget
        : null;
    /**
     * 本 turn 实际路由的 provider,与 activeTurnModel 同时快照。
     *
     * 不能用 opts.providerId: 它是**会话创建时**冻结的值,而 idle 会话可以热切 provider ——
     * host 的 applyRuntimeSetModelChange 会带着 `{ providerId }` 调 setModel。窗口上限按
     * (provider, model) 解析, 只更新 model 会让下一 turn 拿新模型去问**旧路由**。
     */
    let activeTurnProviderId: string | null | undefined = opts.providerId;
    let lastNativeContextWindow: number | null = null;
    let lastNativeContextWindowTurnId: string | null = null;
    let hasActivatedRootTurn = false;
    /**
     * Native usage reports the effective usable window, including model limits and
     * reserved headroom. Catalog windows and requested limits cannot replace it,
     * even after a model switch. Only use turn-scoped configuration/catalog data
     * as a fallback until native has reported a valid window. Missing fields in
     * later events must not erase an already observed native capacity.
     */
    const resolveUsageContextWindow = (reported: number | null): number | null => {
      if (reported !== null && Number.isFinite(reported) && reported > 0) {
        lastNativeContextWindow = reported;
        return reported;
      }
      if (lastNativeContextWindow !== null) return lastNativeContextWindow;
      const configured = activeTurnContextLimit;
      if (configured && Number.isFinite(configured) && configured > 0) return configured;
      const verified = activeTurnModel
        ? (this.deps.resolveVerifiedContextWindow?.(activeTurnProviderId, activeTurnModel) ?? null)
        : null;
      return verified !== null && Number.isFinite(verified) && verified > 0 ? verified : null;
    };

    let sdkSessionId: string | undefined;
    let currentTurnId: string | null = null;
    // app-server emits one cumulative diff per thread. Descendant threads use
    // different turn ids, but their changes belong to the active root turn;
    // retain each thread's latest snapshot and publish one merged diff.
    const turnDiffSnapshots = new Map<string, string>();
    // 最近一次累计 diff 超过 app-server 单行上限、被宿主丢弃正文的线程。它们本轮的 diff
    // 未知, 合并结果不能当成完整改动发布。
    const oversizedTurnDiffThreads = new Set<string>();
    const splitTurnDiffBlocks = (diff: string): string[] => diff
      .split(/(?=^diff --git )/m)
      .filter((block) => block.startsWith('diff --git '));
    const splitTurnDiffBlockHunks = (block: string): { header: string; hunks: string[] } => {
      const normalized = block.endsWith('\n') ? block.slice(0, -1) : block;
      const firstHunk = normalized.search(/^@@ /m);
      if (firstHunk < 0) return { header: normalized, hunks: [] };
      return {
        header: normalized.slice(0, firstHunk).replace(/\n+$/, ''),
        hunks: normalized.slice(firstHunk).split(/(?=^@@ )/m).filter(Boolean),
      };
    };
    const mergeTurnDiffSnapshots = (): { diff: string; complete: boolean } => {
      const blocks = new Map<string, string[]>();
      for (const snapshot of turnDiffSnapshots.values()) {
        for (const block of splitTurnDiffBlocks(snapshot)) {
          const parsed = splitTurnDiffBlockHunks(block);
          const key = parsed.header.split('\n', 1)[0] ?? parsed.header;
          const existing = blocks.get(key) ?? [];
          existing.push(block);
          blocks.set(key, existing);
        }
      }
      let complete = true;
      let diff = '';
      for (const fileBlocks of blocks.values()) {
        if (fileBlocks.length === 1) {
          diff += fileBlocks[0]!.endsWith('\n') ? fileBlocks[0] : `${fileBlocks[0]}\n`;
          continue;
        }
        const composed = composeTurnDiffBlocks(fileBlocks, splitTurnDiffBlockHunks);
        complete &&= composed.complete;
        diff += composed.block;
      }
      return { diff, complete };
    };
    /** `diff` 为 null 表示宿主丢弃了这次超限的累计 diff, 该线程本轮内容未知。 */
    const publishTurnDiff = (threadKey: string, turnId: string, diff: string | null): void => {
      if (diff) turnDiffSnapshots.set(threadKey, diff);
      else turnDiffSnapshots.delete(threadKey);
      if (diff === null) oversizedTurnDiffThreads.add(threadKey);
      else oversizedTurnDiffThreads.delete(threadKey);
      if (oversizedTurnDiffThreads.size > 0) {
        eventQueue.push({
          type: 'turn_diff',
          data: { turnId, diff: '', cwd: opts.workingDir, omitted: 'oversized' },
          source: 'codex',
        });
        return;
      }
      const merged = mergeTurnDiffSnapshots();
      eventQueue.push({
        type: 'turn_diff',
        data: {
          turnId,
          diff: merged.diff,
          cwd: opts.workingDir,
          isComplete: merged.complete,
        },
        source: 'codex',
      });
    };
    let isTurnInFlight = false;
    const yieldedExecCellsByTurnId = new Map<string, Map<string, YieldedExecCell[]>>();
    const yieldContinuationClaims = new Map<number, YieldContinuationClaim>();
    const interactionContinuationClaims = new Map<number, InteractionContinuationClaim>();
    let interactionContinuation: InteractionContinuationClaim | null = null;
    const interactionIdleWaiters = new Set<() => void>();
    const yieldContinuationListeners = new Set<(
      continuationId: number,
      state: 'awaiting' | 'active' | 'cancelled',
    ) => void>();
    let nextYieldContinuationId = 1;
    let activeYieldContinuationId: number | null = null;
    let yieldContinuationInFlight = false;
    let yieldContinuationAbort: AbortController | null = null;
    let yieldContinuationIdleWaiters: Array<(cancelled: boolean) => void> = [];
    let yieldContinuationProductFailed = false;
    const emitYieldContinuationState = (
      continuationId: number,
      state: 'awaiting' | 'active' | 'cancelled',
    ): void => {
      for (const listener of [...yieldContinuationListeners]) {
        try {
          listener(continuationId, state);
        } catch (e) {
          log.warn('yield continuation listener threw', { error: String(e) });
        }
      }
    };
    const activeYieldContinuationClaim = (): YieldContinuationClaim | null =>
      activeYieldContinuationId === null
        ? null
        : yieldContinuationClaims.get(activeYieldContinuationId) ?? null;
    const releaseSettledYieldContinuationClaim = (claim: YieldContinuationClaim): void => {
      if (!claim.settled || claim.pendingBoundaryEvents > 0) return;
      yieldContinuationClaims.delete(claim.id);
    };
    // Human replies use the existing product-boundary contract, but never the
    // yield claim itself: an answer may have to wait for a yielded cell first.
    const retainInteractionContinuation = (turnId: string, requestId: string): InteractionContinuationClaim => {
      const claim = interactionContinuation ?? {
        id: nextYieldContinuationId++, state: 'awaiting' as const, settled: false,
        pendingBoundaryEvents: 0, turnIds: new Set<string>(), requestIds: new Set<string>(),
        pendingSends: 0, sendTail: Promise.resolve(), abort: new AbortController(),
      };
      interactionContinuation = claim;
      interactionContinuationClaims.set(claim.id, claim);
      claim.turnIds.add(turnId);
      claim.requestIds.add(requestId);
      claim.state = 'awaiting';
      return claim;
    };
    const releaseInteractionClaim = (claim: InteractionContinuationClaim): void => {
      if (claim.settled && claim.pendingBoundaryEvents === 0) interactionContinuationClaims.delete(claim.id);
    };
    const retireInteractionClaim = (claim: InteractionContinuationClaim, cancelled: boolean, notifyCancellation = cancelled): void => {
      claim.settled = true;
      if (interactionContinuation === claim) interactionContinuation = null;
      if (cancelled) {
        // Failure must be delivered as an error, not as a cancellation callback:
        // scheduled consumers treat that callback as successful teardown.
        claim.state = notifyCancellation ? 'cancelled' : 'active';
        claim.abort.abort();
        if (notifyCancellation) emitYieldContinuationState(claim.id, 'cancelled');
      }
      releaseInteractionClaim(claim);
    };
    const cancelInteractionContinuation = (reason: string, notifyCancellation = false): InteractionContinuationClaim | null => {
      const claim = interactionContinuation;
      if (!claim) return null;
      retireInteractionClaim(claim, true, notifyCancellation);
      for (const requestId of claim.requestIds) {
        eventQueue.push({ type: 'interaction_dismissed',
          data: { requestId, reason, resolvedAs: 'deny' }, source: 'codex' });
      }
      claim.requestIds.clear();
      return claim;
    };
    const interactionCanFinish = (claim: InteractionContinuationClaim): boolean =>
      !claim.settled && claim.requestIds.size === 0 && claim.pendingSends === 0 &&
      !isTurnInFlight && !isTurnStartPending && !activeYieldContinuationClaim() && !yieldContinuationInFlight;
    const finishIdleInteraction = (claim: InteractionContinuationClaim, cancelled = false): void => {
      if (!interactionCanFinish(claim)) return;
      retireInteractionClaim(claim, cancelled);
      // SDK usage was already delivered on its claimed boundary. Never replay it.
      eventQueue.push({ type: 'done', data: { type: 'codex/event/task_complete', cancelled }, source: 'codex' });
      eventQueue.push({ type: 'status', data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false }, source: 'codex' });
    };
    const finishInteractionWithoutFollowUp = (requestId: string): void => {
      const claim = interactionContinuation;
      if (!claim?.requestIds.delete(requestId)) return;
      finishIdleInteraction(claim, true);
    };
    const flushInteractionIdleWaiters = (): void => {
      for (const resolve of [...interactionIdleWaiters]) resolve();
    };
    async function sendInteractionContinuation(
      requestId: string, message: UserMessage, options: CodexInternalSendOptions,
      failureContext: string,
      steerTurnId?: string | null,
    ): Promise<void> {
      const claim = interactionContinuation;
      if (!claim || !claim.requestIds.delete(requestId) || claim.settled) return;
      claim.pendingSends += 1;
      claim.sendTail = claim.sendTail.then(async () => {
        if (claim.settled || closed) return;
        if (steerTurnId && isTurnInFlight && currentTurnId === steerTurnId) {
          try {
            await handle.steer!(message, { ...options, signal: claim.abort.signal });
            return;
          } catch (error) {
            if (claim.settled || closed) return;
            // Only a definite pre-accept rejection can become a fresh turn.
            // A timeout/transport failure may already have delivered the answer.
            const message = error instanceof Error ? error.message : String(error);
            if (!/\bno active (?:Codex )?turn to steer\b/i.test(message)) {
              eventQueue.push({ type: 'error', data: {
                message: `Async question answer delivery failed: ${message}`, isTerminal: false,
              }, source: 'codex' });
              return;
            }
          }
        }
        if (await waitForYieldContinuationIdle()) return;
        while (!claim.settled && (isTurnInFlight || isTurnStartPending)) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              interactionIdleWaiters.delete(wake);
              claim.abort.signal.removeEventListener('abort', wake);
              resolve();
            };
            interactionIdleWaiters.add(wake);
            claim.abort.signal.addEventListener('abort', wake, { once: true });
          });
        }
        if (claim.settled || closed) return;
        claim.state = 'active';
        emitYieldContinuationState(claim.id, 'active');
        await handle.send(message, { ...options, signal: claim.abort.signal,
          throwOnStartFailure: true, [CODEX_INTERACTION_CONTINUATION]: true } as CodexInternalSendOptions);
      }).catch((error: unknown) => {
        if (claim.settled || closed) return;
        cancelInteractionContinuation('interaction_continuation_failed');
        eventQueue.push({ type: 'error', data: {
          message: `${failureContext}: ${String(error)}`, isTerminal: true,
        }, source: 'codex' });
        eventQueue.push({ type: 'status', data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false }, source: 'codex' });
        eventQueue.push({ type: 'done', data: { type: 'codex/event/task_complete' }, source: 'codex' });
      }).finally(() => {
        claim.pendingSends -= 1;
        finishIdleInteraction(claim);
      });
      await claim.sendTail;
    }
    const yieldItemLedgerKey = (record: Record<string, unknown> | null): string => {
      if (!record) return '';
      for (const key of ['id', 'call_id', 'callId'] as const) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value;
      }
      return '';
    };
    const abortYieldContinuationSend = (): void => {
      const pending = yieldContinuationAbort;
      yieldContinuationAbort = null;
      try {
        pending?.abort();
      } catch (error) {
        log.debug('yield continuation abort controller threw', { error: String(error) });
      }
    };
    const forgetSettledYieldCells = (turnId: string, item: unknown): void => {
      const settledIds = extractSettledYieldCellIdsFromCodexItem(item);
      if (settledIds.length === 0) return;
      const existing = yieldedExecCellsByTurnId.get(turnId);
      if (existing) {
        for (const [itemId, cells] of [...existing.entries()]) {
          const remaining = cells.filter((cell) => !settledIds.includes(cell.cellId));
          if (remaining.length === 0) existing.delete(itemId);
          else existing.set(itemId, remaining);
        }
        if (existing.size === 0) yieldedExecCellsByTurnId.delete(turnId);
      }
      const claim = activeYieldContinuationClaim();
      if (!claim) return;
      for (const cellId of settledIds) claim.settledCellIds.add(cellId);
    };
    const rememberYieldedExecCells = (
      turnId: string | undefined,
      item: unknown,
      phase: 'updated' | 'completed',
    ): void => {
      if (!turnId) return;
      if (completedTurnIds.has(turnId) || terminalErroredTurnIds.has(turnId)) return;
      const record = item && typeof item === 'object' && !Array.isArray(item)
        ? item as Record<string, unknown>
        : null;
      const itemId = yieldItemLedgerKey(record);
      const cells = dedupeCells([
        ...extractYieldedExecCellsFromCodexItem(item),
        ...extractAliveYieldCellsFromCodexItem(item),
      ]);
      const existing = yieldedExecCellsByTurnId.get(turnId) ?? new Map<string, YieldedExecCell[]>();
      if (cells.length === 0) {
        if (phase === 'completed' && itemId) {
          // Named completions drop that item. Nameless completions share the
          // anonymous bucket; an unmarked sibling (short exec Exit 0) must not
          // wipe still-running cells. Settled waits drop one cell_id via
          // forgetSettledYieldCells below — never delete('').
          existing.delete(itemId);
        }
      } else if (itemId) {
        existing.set(itemId, cells);
      } else if (phase === 'completed') {
        // Nameless exec and wait share the same anonymous bucket. A later wait
        // that is still running must accumulate, not replace the yielded exec.
        // Only completed snapshots are authoritative; nameless itemUpdated
        // cannot later be forgotten without an id.
        const anonymous = existing.get('') ?? [];
        existing.set('', dedupeCells([...anonymous, ...cells]));
      }
      if (existing.size === 0) yieldedExecCellsByTurnId.delete(turnId);
      else yieldedExecCellsByTurnId.set(turnId, existing);
      forgetSettledYieldCells(turnId, item);
    };
    const cellsForCompletedTurn = (turnId: string): YieldedExecCell[] => {
      const byItem = yieldedExecCellsByTurnId.get(turnId);
      if (!byItem) return [];
      return dedupeCells([...byItem.values()].flat());
    };
    const attachYieldContinuationClaim = (
      event: AgentEvent,
      claim: YieldContinuationClaim,
    ): void => {
      event.turnContinuationId = claim.id;
      claim.pendingBoundaryEvents += 1;
    };
    const mintYieldContinuationClaim = (
      cells: YieldedExecCell[],
      originTurnId: string,
      retryCount: number,
    ): YieldContinuationClaim => {
      const claim: YieldContinuationClaim = {
        id: nextYieldContinuationId++,
        state: 'awaiting',
        cells,
        settledCellIds: new Set(),
        pendingBoundaryEvents: 0,
        settled: false,
        retryCount,
        originTurnId,
        continuationTurnId: null,
        permissionPolicy: activeTurnPermissionPolicy,
        capabilitySelectionText: '',
        autoReviewIntent: '',
        deferredPlanText: null,
        deferredPlanTurnId: null,
        deferredPlanCapabilitySelectionText: '',
      };
      yieldContinuationClaims.set(claim.id, claim);
      activeYieldContinuationId = claim.id;
      yieldContinuationProductFailed = false;
      log.info('yield continuation claim created', {
        continuationId: claim.id,
        originTurnId,
        cellIds: cells.map((cell) => cell.cellId),
        retryCount,
      });
      return claim;
    };
    const claimOwnsTurn = (claim: YieldContinuationClaim, turnId: string | null | undefined): boolean => {
      if (!turnId) return false;
      return claim.originTurnId === turnId || claim.continuationTurnId === turnId;
    };
    const bindYieldContinuationTurn = (turnId: string): void => {
      const claim = activeYieldContinuationClaim();
      if (!claim || claim.settled || claim.continuationTurnId) return;
      claim.continuationTurnId = turnId;
    };
    const flushYieldContinuationIdleWaiters = (cancelled = false): void => {
      if (!cancelled && (activeYieldContinuationClaim() != null || yieldContinuationInFlight)) return;
      const waiters = yieldContinuationIdleWaiters;
      yieldContinuationIdleWaiters = [];
      for (const resolve of waiters) resolve(cancelled);
    };
    const waitForYieldContinuationIdle = async (): Promise<boolean> => {
      if (yieldContinuationProductFailed) return true;
      if (activeYieldContinuationClaim() == null && !yieldContinuationInFlight) return false;
      return await new Promise<boolean>((resolve) => {
        yieldContinuationIdleWaiters.push(resolve);
      });
    };
    const emitCancelledYieldProductDone = (): void => {
      eventQueue.push({
        type: 'done',
        data: {
          type: 'codex/event/task_complete',
          cancelled: true,
        },
        source: 'codex',
      });
      eventQueue.push({
        type: 'status',
        data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
        source: 'codex',
      });
    };
    const cancelActiveYieldContinuation = (reason: string): YieldContinuationClaim | null => {
      const claim = activeYieldContinuationClaim();
      abortYieldContinuationSend();
      if (!claim || claim.settled) return null;
      claim.state = 'cancelled';
      claim.settled = true;
      activeYieldContinuationId = null;
      yieldContinuationInFlight = false;
      log.info('yield continuation cancelled', { reason, continuationId: claim.id });
      emitYieldContinuationState(claim.id, 'cancelled');
      releaseSettledYieldContinuationClaim(claim);
      flushYieldContinuationIdleWaiters(true);
      // Cancel is a product terminal. Do not leak a deferred plan cycle into the
      // next user send after Stop / owned-turn failure / replacement send.
      planCycleActive = false;
      proposedPlanText = null;
      return claim;
    };
    const discardYieldContinuationClaims = (reason: string): void => {
      abortYieldContinuationSend();
      if (yieldContinuationClaims.size > 0) {
        log.debug('discarding yield continuation claims', {
          reason,
          continuationIds: [...yieldContinuationClaims.keys()],
        });
      }
      activeYieldContinuationId = null;
      yieldContinuationInFlight = false;
      yieldedExecCellsByTurnId.clear();
      for (const claim of yieldContinuationClaims.values()) {
        claim.settled = true;
        releaseSettledYieldContinuationClaim(claim);
      }
      yieldContinuationClaims.clear();
      flushYieldContinuationIdleWaiters(true);
    };
    const releaseYieldContinuationEvent = (event: AgentEvent): void => {
      if (event.turnContinuationId === undefined) return;
      const interactionClaim = interactionContinuationClaims.get(event.turnContinuationId);
      if (interactionClaim) {
        interactionClaim.pendingBoundaryEvents = Math.max(0, interactionClaim.pendingBoundaryEvents - 1);
        releaseInteractionClaim(interactionClaim);
        return;
      }
      const claim = yieldContinuationClaims.get(event.turnContinuationId);
      if (!claim) return;
      claim.pendingBoundaryEvents = Math.max(0, claim.pendingBoundaryEvents - 1);
      releaseSettledYieldContinuationClaim(claim);
    };
    const emitYieldContinuationFailure = (opts: {
      reason: 'yield-continuation-start-failed' | 'yield-continuation-incomplete';
      message: string;
      cells: YieldedExecCell[];
      detail?: string;
    }): void => {
      cancelInteractionContinuation(opts.reason);
      log.warn(
        opts.reason === 'yield-continuation-start-failed'
          ? 'yield continuation turn failed to start'
          : 'yield continuation did not retrieve execution results',
        {
          reason: opts.reason,
          ...(opts.detail ? { detail: opts.detail } : {}),
          cellIds: opts.cells.map((cell) => cell.cellId),
        },
      );
      eventQueue.push({
        type: 'error',
        data: {
          message: opts.message,
          isTerminal: true,
          reason: opts.reason,
        },
        source: 'codex',
      });
      eventQueue.push({
        type: 'status',
        data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
        source: 'codex',
      });
      // Failure is a product terminal. Latch so later ask_user / plan answers
      // cannot treat idle as permission to start another turn, and dismiss
      // unfinished cards from the failed product turn.
      yieldContinuationProductFailed = true;
      flushYieldContinuationIdleWaiters(true);
      planCycleActive = false;
      proposedPlanText = null;
      dismissAllPending(opts.reason, 'deny');
      dismissAllPendingUserInput(opts.reason);
    };
    const emitYieldContinuationStartFailure = (error: unknown, cells: YieldedExecCell[]): void => {
      emitYieldContinuationFailure({
        reason: 'yield-continuation-start-failed',
        message: `yield continuation turn failed to start: ${String(error)}`,
        cells,
        detail: String(error),
      });
    };
    // Missing progress or exhausted retries do not prove a handle was lost.
    // Even not-found can mean a completed cell was already consumed.
    const emitYieldContinuationIncomplete = (cells: YieldedExecCell[], reason: string): void => {
      emitYieldContinuationFailure({
        reason: 'yield-continuation-incomplete',
        message: 'Unable to retrieve the execution result. Automatic continuation has stopped. Ask the assistant to check the existing execution result.',
        cells,
        detail: reason,
      });
    };
    async function startYieldContinuation(claim: YieldContinuationClaim): Promise<void> {
      if (closed || yieldContinuationInFlight || claim.state !== 'awaiting' || claim.settled) return;
      yieldContinuationInFlight = true;
      claim.state = 'active';
      emitYieldContinuationState(claim.id, 'active');
      const abort = new AbortController();
      yieldContinuationAbort = abort;
      const sendOptions: CodexInternalSendOptions = {
        [CODEX_YIELD_CONTINUATION]: claim.retryCount + 1,
        [CODEX_INTERNAL_CONTINUATION]: true,
        throwOnStartFailure: true,
        signal: abort.signal,
        ...(claim.permissionPolicy
          ? { turnPermissionPolicy: claim.permissionPolicy }
          : {}),
        ...(claim.capabilitySelectionText
          ? { [CODEX_INHERITED_CAPABILITY_SELECTION]: claim.capabilitySelectionText }
          : {}),
        ...(claim.autoReviewIntent
          ? { [CODEX_AUTO_REVIEW_INTENT]: claim.autoReviewIntent }
          : {}),
      };
      try {
        await handle.send(
          { type: 'user', content: formatYieldContinuationPrompt(claim.cells) },
          sendOptions,
        );
      } catch (error) {
        const alreadySettled = claim.settled || abort.signal.aborted;
        if (activeYieldContinuationId === claim.id) activeYieldContinuationId = null;
        yieldContinuationInFlight = false;
        if (alreadySettled) {
          releaseSettledYieldContinuationClaim(claim);
          return;
        }
        claim.settled = true;
        emitYieldContinuationStartFailure(error, claim.cells);
        releaseSettledYieldContinuationClaim(claim);
      } finally {
        if (yieldContinuationAbort === abort) yieldContinuationAbort = null;
        if (claim.settled || activeYieldContinuationId !== claim.id) {
          yieldContinuationInFlight = false;
        }
      }
    }
    /**
     * 本 handle 上「起过多少个 turn」的单调计数器,每个新 turn 首次被置活时 +1。
     *
     * 存在的唯一理由:延迟很久的善后动作(upstream-idle 看门狗那条要等两次 interrupt
     * ack、最长 20s)不能只看**当下**有没有 turn 在跑 —— 新 turn 完全可能在这段窗口里
     * 起来又正常结束,把 isTurnInFlight / currentTurnId 双双复位,善后于是误判成"没人
     * 用了"并关掉这个已被证明健康的 host(review #944 第十八轮 P1)。存量瞬时状态答不了
     * "期间有没有发生过新活儿",单调计数器可以。
     *
     * 与 sendGeneration 的区别:那个按 send() 计数,起不来 turn 的 send(RPC 失败、
     * 被拒)也会 +1,而计划实施 turn 这类不经 send 的路径反而不 +1。这里要的恰恰是
     * "turn 被置活"这件事。
     */
    let turnStartGeneration = 0;
    let isTurnStartPending = false;
    // turn/start RPC 失败(超时/拒绝)后置位: server 可能实际已建 turn,
    // 迟到的孤儿 turnStarted 由 turnStarted handler 拦下并补 interrupt。
    let turnStartFailedWithoutTurnId = false;
    // 孤儿守卫生效期间又有新 turn/start 在飞时, 到达的 turnStarted 归属不明
    // (协议不带 request id: 可能是失败 RPC 的孤儿, 也可能是在飞 RPC 合法的
    // started-before-resp) — 先缓冲隔离, 等响应到了按 turnId 对账: 一致激活,
    // 不一致 interrupt + 墓碑 (codex R9 P2)。缓冲期间不置 currentTurnId,
    // 孤儿 turn 的 item 事件不会被渲染到本次 send 下。
    const bufferedOrphanTurnIds = new Set<string>();
    type TurnCompletedParams = Parameters<NonNullable<ThreadEventHandlers['turnCompleted']>>[0];
    // 缓冲隔离期间到达的**所有** turn 事件按 turnId 排队 (greptile R11 P1 +
    // codex R12 P1): 对账证明合法时激活后按到达序重放 (早期 item/usage 不丢,
    // 终态自然收口 send), 证明孤儿时整队丢弃。只拦 turnStarted 或只缓存终态
    // 都会出反例: 前者让孤儿输出渲染到在飞 send 下, 后者把合法 turn 的
    // 早期输出/终态永久丢掉 (send 卡 generating)。队列元素是重放闭包 —
    // 重放时 buffer 已清空且 turn 已激活, 闭包重进 handler 走正常路径。
    const bufferedTurnEventQueues = new Map<string, Array<() => void>>();
    // 正常完成的 turn 也必须保留墓碑:app-server 允许 turn/completed 早于仍在
    // 后台收尾的 item 事件到达。没有这层墓碑时,currentTurnId 已清空,迟到 item
    // 会重新发出 running status,而该 turn 的 done 已消费完,会话将永久假忙。
    // turn id 在同一 thread 内唯一;墓碑随 session handle 释放,不跨 session 泄漏。
    const completedTurnIds = new Set<string>();
    const terminalErroredTurnIds = new Set<string>();
    // Preserve explicit user Stop until the authoritative turn completion.
    const turnInterruptOrigins = new Map<string, { source: 'user-stop' }>();
    // turn → assistant 正文候选。app-server 对新模型提供 phase，final_answer
    // 优先；旧模型/旧 provider 不带 phase 时回退本 turn 最后一条 agentMessage。
    // turn/completed 把选中的正文放进 done.result，供出口 hook 与 worker 终态消费。
    const assistantReplyByTurn = new Map<string, { lastText: string; finalText?: string }>();
    // daemon 后端 retry-loop 的终局升级 (issue #677): 远端摸不到 Codex 后端时
    // daemon 无限 willRetry, turn 永不收口。同 turn 重试超阈值 → 合成终态错误,
    // 走与终态 error 完全相同的收口路径 (terminalErroredTurnIds + Done status)。
    const turnRetryTracker = new TurnRetryTracker();
    // 上下文压缩不收敛的终局升级 (见 compaction-storm.ts): codex 按陈旧窗口反复
    // 压缩、每次压完水位纹丝不动时, 本地熔断并合成终态错误, 与上面的 retry-loop
    // 升级同路径 (interruptTurnForProviderFailure)。
    const compactionStormTracker = new CompactionStormTracker();
    /**
     * 会话中途切过模型的记录 (from = 本会话最初那个模型)。只服务压缩风暴的诊断
     * 消息 —— 它是这个故障唯一已知的触发路径, 也是用户唯一能自己动手绕开的。
     *
     * `from` 一旦记下就不再更新: 多次切换后要提示的仍是那个「codex 还在按它算窗口」
     * 的最初模型, 而不是中间某一跳 (A→B→C 得 {from:A, to:C})。
     *
     * **切回 from 时整条记录清空** (A→B→A): 那时当前模型与 codex 拿来算窗口的模型
     * 又一致了, 窗口失配这个诱因已经消失, 再提示"切回 A"是让用户去做他刚做过的事。
     * 留着记录还会写出 {from:A, to:A} 这种自相矛盾的文案。清空后若仍压不动, 走的是
     * 不点名原因的那条兜底文案 —— 那时确实不知道原因, 不猜比猜错强。
     *
     * **两个字段都必须是目录 (catalog) id, 不能用 mutableModel** (2026-08-05, Codex
     * review): server 会把请求 id 规范化成只在 wire 上存在的变体 (`gpt-5.4` →
     * `gpt-5.4-codex`), threadSettingsUpdated 只把那个变体写进 mutableModel、**刻意
     * 不动 mutableCatalogModel** (见该处注释)。而 setModel 收到的 newModel 是用户从
     * 选择器点的目录 id。两种口径混着比会同时坏掉这条记录的两个用途:
     *   - 清除判据失效: A→B→A 时 `'gpt-5.4' !== 'gpt-5.4-codex'`, 记录清不掉, 熔断
     *     文案继续声称"本任务切换过模型", 而用户其实已经切回来了;
     *   - 诊断指向一个用户点不到的 id: 文案会让人"切回 gpt-5.4-codex", 但选择器是按
     *     目录渲染的, 那个变体根本不在里面 —— 比不给建议更糟。
     * 记录只在 setModel(唯一的用户切换入口)写入; thread/start 的 'gpt-5' 哨兵解析、
     * thread/resume 的 hydrate、threadSettingsUpdated 的 wire 对齐都不是用户切换,
     * 本来就不该记, 也确实没有写入点。
     */
    let modelSwitchRecord: { from: string; to: string } | null = null;
    /**
     * codex 投出 contextCompaction 边界时的统一入口。
     *
     * 无条件注册: 压缩风暴熔断与 Maker Memory 是否开启无关, 而这个回调此前只在
     * memoryFlushController 存在时才挂上去 —— 关掉 Maker Memory 的用户会连熔断
     * 一起失去。memory flush 侧仍保持原有的「controller 存在才通知」语义。
     */
    const handleCompactBoundary = (): void => {
      // Compaction may drop earlier developer items; the next resume re-delivers the teammate block.
      if (sdkSessionId) this.deliveredTeammateInstructions.delete(sdkSessionId);
      nativeRecovery?.publish('codex', 'contextCompaction', {});
      compactionStormTracker.noteCompaction();
      memoryFlushController?.onCompactBoundary();
    };
    // Collab terminal notifications are one-shot across the whole handle lifetime.
    // The server can retry one after its parent turn/completed notification; remembering
    // normal completions too keeps that retry from looking like a first late terminal.
    const handledCollabTerminalItemIds = new Set<string>();
    const deferredTerminalTurnCompletions = new Map<string, TurnCompletedParams>();
    // 最近一次 thread/tokenUsage/updated 的 last 增量 + contextWindow,
    // 缓存供 turn end 日志读取 (协议本身不在 turn/completed 里带 usage)。
    let lastTurnTokenUsage: TokenUsageBreakdown | null = null;
    let lastModelContextWindow: number | null = null;
    // tokenUsage.total 是 thread 生命周期内的单调累计 cursor。app-server 会重放
    // 相同快照（包括 compaction 的零帧），也可能让旧通知乱序晚到；只有 total
    // 真正前进时，last 才代表一条新的可计费用量 segment。daemon 重启后
    // thread/resume 会开启新的累计代次；旧代次的高水位不能继续挡住新进程的真实用量。
    let usageExecutionGeneration = 0;
    let codexUsageReceiptSeq = 0;
    const settledTurnSegmentIds = new Set<string>();
    const acceptedUsageTotalByThread = new Map<
      string,
      { generation: number; total: TokenUsageBreakdown }
    >();
    const descendantUsageStateByThread = new Map<
      string,
      { generation: number; observedLiveTurnIds: Set<string>; cursor?: TokenUsageBreakdown }
    >();
    const resetAcceptedUsageCursors = (reason: string): void => {
      usageExecutionGeneration += 1;
      acceptedUsageTotalByThread.clear();
      descendantUsageStateByThread.clear();
      log.info('resetting Codex usage cursors for a new app-server execution generation', {
        generation: usageExecutionGeneration,
        reason,
      });
    };
    const nextCodexUsageReceiptId = (prefix: 'codex' | 'codex-child'): string =>
      `${prefix}:${usageExecutionGeneration}:${++codexUsageReceiptSeq}`;
    const buildCodexReceiptUsagePayload = (
      segments: UsageSegment[],
      executionModel: string | undefined,
      turnId: string | undefined,
    ) => {
      if (segments.length === 0) return undefined;
      let promptTokens = 0;
      let completionTokens = 0;
      let reasoningTokens = 0;
      let cachedTokens = 0;
      let cacheCreationTokens = 0;
      for (const segment of segments) {
        promptTokens += segment.inputTokens;
        completionTokens += segment.outputTokens;
        reasoningTokens += segment.reasoningTokens ?? 0;
        cachedTokens += segment.cacheReadTokens ?? 0;
        cacheCreationTokens += segment.cacheCreateTokens ?? 0;
      }
      if (
        promptTokens === 0 &&
        completionTokens === 0 &&
        reasoningTokens === 0 &&
        cachedTokens === 0 &&
        cacheCreationTokens === 0
      ) {
        return undefined;
      }
      const turnOrigin = turnId ? turnOriginByTurnId.get(turnId) : undefined;
      return {
        ...(!opts.remoteHostId ? {
          execution: {
            ...(turnOrigin?.usageRoute ?? activeUsageRoute()),
            ...(executionModel ? { model: executionModel } : {}),
          },
        } : {}),
        promptTokens,
        completionTokens,
        reasoningTokens,
        cachedTokens,
        cacheCreationTokens,
        segments,
      };
    };
    const emitCodexUsageReceipt = (
      segments: UsageSegment[],
      executionModel: string | undefined,
      turnId: string | undefined,
      isSubagent: boolean,
    ): void => {
      const usage = buildCodexReceiptUsagePayload(segments, executionModel, turnId);
      if (!usage) return;
      eventQueue.push({
        type: 'account_usage',
        source: 'codex',
        data: {
          type: 'codex/usage_receipt',
          ...(isSubagent ? { isSubagent: true } : {}),
          usage,
        },
      });
    };
    const takeUnsettledTurnUsage = (turnId?: string, segmentsOverride?: UsageSegment[]) => {
      const sourceSegments = segmentsOverride ?? usageTracker.getTurnUsageSegments();
      const unsettled = sourceSegments.filter(
        (segment) => !segment.id || !settledTurnSegmentIds.has(segment.id),
      );
      if (unsettled.length === 0) return undefined;
      for (const segment of unsettled) {
        if (segment.id) settledTurnSegmentIds.add(segment.id);
      }
      const turnOrigin = turnId ? turnOriginByTurnId.get(turnId) : undefined;
      return buildCodexReceiptUsagePayload(
        unsettled,
        turnOrigin?.model ?? activeTurnModel ?? mutableModel,
        turnId,
      );
    };
    const flushUnsettledTurnUsageReceipt = (turnId?: string, segmentsOverride?: UsageSegment[]): void => {
      const usage = takeUnsettledTurnUsage(turnId, segmentsOverride);
      if (!usage) return;
      eventQueue.push({
        type: 'account_usage',
        source: 'codex',
        data: {
          type: 'codex/usage_receipt',
          usage,
        },
      });
    };
    /**
     * 已产出过模型内容(item 或 reasoning 增量)的 turn id。
     *
     * 只用于判断服务过载错误能否安全重投：容量拒绝发生在 admission 阶段时模型
     * 一个字都没写过，重投同一份 turnParams 不会重复任何副作用；一旦已经产出过
     * 内容（写过文件、跑过命令），重放就会让模型重做已完成的工作，那种情况必须
     * 交回用户决定。
     *
     * **按 turn 记账而不是一个会话级标量**: 被 Stop 的旧 send 的隔离 start 若带着缓冲事件
     * 回包(那要按"有产出"处理), 标量写的是**当前**这一轮的账 —— 而新一轮的 turnStarted 若
     * 进过缓冲或作为同 turn 通知到达, 都不会把它清掉, 于是新消息一次本来安全的零产出容量
     * 重投被误判成"有产出, 不重投", 自动重试静默失效(review #844 codex P1)。
     * 每个写入方都拿得到自己的 turnId, 读取方(scheduleTurnReplayRetry)拿得到死 turn 的 id,
     * 按 id 记账后跨轮污染在结构上就不成立, 也不再需要"换 turn 才清零"这类时序守卫。
     */
    const producedOutputTurnIds = new Set<string>();
    // Capture whether normal model work preceded this compaction. The compaction
    // item itself also counts as model work in the generic overload guard.
    const compactingTurnIds = new Set<string>();
    const completedSummaryRecoveryTurnIds = new Set<string>();
    const normalModelWorkTurnIds = new Set<string>();
    const noteRecoveryModelWork = (turnId: string, item?: unknown): void => {
      if ((item as { type?: unknown } | undefined)?.type !== 'contextCompaction') normalModelWorkTurnIds.add(turnId);
    };
    const SUMMARY_RECOVERY = 'remote-compaction-summary';
    const UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RECOVERY = 'unsupported_persisted_item_context';
    const UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RE =
      /\bunsupported_persisted_item_context\b|persisted response contains[\s\S]{0,160}\bcannot replay\b/i;
    const isUnsupportedPersistedItemContextError = (
      error: { message?: string; additionalDetails?: unknown } | null | undefined,
    ): boolean => {
      const message = typeof error?.message === 'string' ? error.message : '';
      const details = typeof error?.additionalDetails === 'string' ? error.additionalDetails : '';
      return UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RE.test(details ? `${message}\n${details}` : message);
    };
    /**
     * 服务过载退避重投状态。`retry` 由 send() 每轮登记，闭包持有该 turn 的
     * turnParams 与响应处理逻辑，因此重投投递的是同一条用户消息、同一套策略，
     * 不会因为期间 mutable 配置变化而偷偷换参数。
     */
    let overloadRetry: {
      retry: (continueHistory?: boolean) => Promise<void>;
      inputAcceptedInNativeHistory: boolean;
      /**
       * 同一 logical send 已消耗的外层重放次数，所有 provider failure policy 共享。
       * policy 切换不重置：否则 capacity 4 次 + terminal-rate-limit 2 次会把同一条
       * 用户输入最多重放 6 次，扩大请求量与重复副作用风险。各 policy 的
       * maxAttempts 是它愿意接受的**总重放上限**，不是独立配额。
       */
      attempt: number;
      /** One automatic recovery per logical send; a failed fallback cannot loop. */
      automaticRecoveryAttempted: boolean;
      /**
       * `error` notification 只登记恢复意图；权威的 turn/completed 到达后才真正重投。
       * 单一事实源放在 logical send 状态上，不再分散到各个 turn/start 请求条目。
       */
      pendingAutomaticRecovery: { deadTurnId: string; reason: string } | null;
      timer: ReturnType<typeof setTimeout> | null;
      /**
       * 重投的 turn/start RPC 是否在途。计时器到点后 `timer` 已清空、新 turn 又
       * 尚未激活，中间这段窗口若报 idle，并发 send 会被误接受并把原消息静默丢掉。
       * 刻意用独立标记而不是复用 `isTurnStartPending`：后者在正常 send 路径上被
       * 既有语义要求保持 idle（终态先于 turn/start 响应到达时，coordinator 必须
       * 看到 idle 才能收口，否则 send 挂死），不能一起收紧。
       */
      inFlight: boolean;
      /**
       * 本轮 send 的取消信号是否已 abort。由 send() 闭包提供 —— `sendOpts` 只在
       * 那个作用域里可见，而重投的失败收口判断发生在本文件的调度器作用域。
       */
      isCancelled: () => boolean;
      /**
       * 冻结 turnParams 时生效的权限档。判断「重投持的策略是否比当前更宽」要靠它：
       * 只看最近一次模式转换会漏掉 Full access → Ask → Auto 这类中间态（Ask→Auto
       * 不算收紧，会把延迟中断标记清掉，而冻结的 Full access 仍然更宽）。
       */
      launchedPermissionMode: PermissionMode;
      /** Service tier frozen for the logical send and any safe retry. */
      serviceTier?: ServiceTier | null;
      /**
       * 在途 RPC 期间又收到容量失败 → 那条错误被延后处理（既没排计时器也没收口）。
       * RPC settle 且新 turn 没能激活时，必须凭这个标记补排一次，否则逻辑 send
       * 永久悬空：错误已被落墓碑、响应因墓碑拒绝激活、inFlight 又被 finally 清掉，
       * 没有任何计时器或终态事件残留（review #844 codex P1）。
       */
      deferredCapacityFailure: { deadTurnId: string | null } | null;
      /** 这份重投状态属于哪一轮 send(判断"尾巴动作还有没有权限动全局状态")。 */
      sendGen: number;
      /** 摘掉本轮 send 信号的 abort 监听（状态被替换 / 收口时必须调）。 */
      disposeSignalWatch: (() => void) | null;
    } | null = null;
    /**
     * 在飞的 turn/start 请求登记表: 请求序号 → 该请求自己的状态。
     *
     * 为什么必须是**表**而不是几个标量: 这个文件其余部分假定"同一时刻只有一个 start 在
     * 飞", 但 Stop 会让 handle 变 idle —— 用户可以在被 Stop 的那次 RPC 仍在飞时发下一条
     * 消息, 于是确实会有两个 start 并存。用标量记"哪一次要被隔离 / 有没有 start 在飞"时,
     * 后一个请求会把前一个的记账覆盖掉: 被 Stop 的旧 turn 于是逃过隔离、在响应回来时被
     * 正常激活并继续跑工具; 反过来也可能把合法的新 turn 误杀
     * (review #844 codex P1, 连续四轮都栽在同一个形状上)。
     *
     * 每个 per-request 的事实都住在自己的条目里, 请求 settle 时整条删掉, 天然不串味;
     * "有没有 start 在飞"一律由 `inFlightStarts.size` 派生, 不再有第二份真相。
     */
    type UsageRoute = { providerId: string | null; credentialMode: AgentCredentialMode | null };
    const activeUsageRoute = (): UsageRoute => ({
      providerId: activeTurnProviderId ?? null,
      credentialMode: (activeTurnProviderId === opts.providerId ? sessionCredentialMode :
        this.deps.isCodexAccountProvider?.(activeTurnProviderId) ? 'oauth-bearer' :
          resolveAgentCredentialMode({ agentKind: 'codex', providerId: activeTurnProviderId, model: activeTurnModel }) ?? sessionCredentialMode) ?? null,
    });
    const inFlightStarts = new Map<number, {
      usageRoute: UsageRoute;
      quarantined: boolean;
      terminalSettled: boolean;
      capabilitySelectionText: string;
      /** Catalog model frozen for this turn/start request. */
      model?: string;
      /** Service tier frozen for this turn/start request. */
      serviceTier?: ServiceTier | null;
      sendGen: number;
      startedAtMs: number;
    }>();
    /** 每次 turn/start RPC 的自增序号, 作为登记表的键。 */
    let turnStartSeq = 0;
    /**
     * 每轮 send 的自增世代。
     *
     * Stop 会让 handle 变 idle, 于是被 Stop 的那一轮 send 还有"尾巴"在跑(它的 RPC 尚未
     * settle、迟到的通知、失败清理), 而**下一轮 send 可能已经接管会话**。这些尾巴动作若
     * 照旧操作全局状态(推终态、把 currentTurnId 当自己的孤儿收掉), 就会二次收口、甚至误杀
     * 新一轮的合法 turn(review #844 codex/greptile P1)。判据统一为"我这一轮还是最新世代吗"。
     */
    let sendGeneration = 0;

    /** 登记一次即将发出的 turn/start, 返回它的序号。 */
    const beginTurnStart = (
      ownerSendGen: number,
      capabilitySelectionText: string,
      serviceTier?: ServiceTier | null,
    ): number => {
      const seq = ++turnStartSeq;
      inFlightStarts.set(seq, {
        usageRoute: activeUsageRoute(),
        quarantined: false,
        terminalSettled: false,
        capabilitySelectionText,
        ...(activeTurnModel ? { model: activeTurnModel } : {}),
        ...(serviceTier !== undefined ? { serviceTier } : {}),
        sendGen: ownerSendGen,
        startedAtMs: Date.now(),
      });
      isTurnStartPending = true;
      return seq;
    };

    /**
     * 注销一次已 settle 的 turn/start。
     *
     * `isTurnStartPending` 随之按"还有没有别的 start 在飞"重算 —— 直接置 false 会在两个
     * start 并存时把属于**另一个**请求的状态清掉(review #844 codex P1)。
     */
    const endTurnStart = (seq: number): void => {
      inFlightStarts.delete(seq);
      isTurnStartPending = inFlightStarts.size > 0;
    };

    /**
     * 除了 `seq` 这一次, 还有别的 turn/start 在飞吗。
     *
     * 缓冲集里的歧义 started **无法归属**(协议层分不清失败 RPC 的孤儿与在飞 RPC 的
     * started-before-resp), 所以一个 id 只有在**所有候选归属方都被排除**之后才能被坐实成
     * 孤儿 —— 也就是没有别的 start 还在飞的时候。隔离(reject)与对账(resolve)两条路共用这条
     * 判据(review #844 codex P1)。
     *
     * 显式传 seq 而不是判 `inFlightStarts.size > 1`: 后者只在"调用点一定早于本请求
     * endTurnStart"时才等价, 而那正是本 PR 反复踩过的隐式耦合。
     */
    /**
     * turnId → 生出它的那一次 turn/start 的 seq。
     *
     * 用途只有一个: 判断"空 id 的容量拒绝能不能算在当前活跃 turn 头上"。活跃 turn 的
     * 归属方若已 settle, 而登记表里还躺着**别人**的 start(典型: Stop 留下的旧 RPC), 那条
     * 空 id 通知就可能是那一位的 —— 算在活跃 turn 头上会把一个正常在跑的 turn 落墓碑并
     * 重放它的输入(review #844 codex P1)。
     *
     * sendGen 则回答"这个 turn 属于哪一轮 send": 退避 / 延后中的重投属于某一轮, 一个**不属于
     * 那一轮**的 turn 的迟到终态不得替它收口, 也不得顺手撤销它的重投
     * (review #844 greptile P1)。
     *
     * 按 turnId 建索引而不是存一个"当前 turn 的归属方"标量: 后者要跟着 currentTurnId 的
     * 每一处清理同步, 漏一处就读到上一个 turn 的归属 —— 本 PR 已经在别的标量上踩过。
     * 键就是 turnId 本身, 旧条目不可能被当成另一个 turn 的答案。
     */
    const turnOriginByTurnId = new Map<string, {
      usageRoute: UsageRoute;
      startSeq: number | null;
      sendGen: number;
      startedAtMs: number;
      /** Catalog model accepted for this turn; spawn cards freeze inheritance from this value. */
      model?: string;
      /** Service tier accepted for this turn; usage segments must read this, not mutable session state. */
      serviceTier?: ServiceTier | null;
    }>();

    const previousCompactionModelRejection = (errorThread: string, turnId: string): CodexDownshiftModelRejection | undefined => {
      if (opts.remoteHostId || errorThread !== threadId || !turnId) return;
      const rejection = this.deps.getRejectedCodexDownshiftModel?.(sid, errorThread, turnId);
      const target = turnOriginByTurnId.get(turnId)?.model;
      if (rejection && target && target === activeTurnModel && rejection.model !== target
        && rejection.model !== activeTurnWireModel && rejection.model !== mutableModel) return rejection;
    };

    const hasOtherInFlightStart = (seq: number): boolean => {
      for (const other of inFlightStarts.keys()) if (other !== seq) return true;
      return false;
    };

    /**
     * 标记某次在飞的 start:它的响应回来时**不得激活**带回的 turn, 必须落墓碑 + interrupt。
     *
     * 两个来源:
     *  - 已接管一条**不带 turnId** 的容量拒绝(app-server 尚未回包时的空 id 形状): 要等响应
     *    回来才知道那条失败说的是哪个 turn —— 记最新那一次(错误紧跟在它之后到达);
     *  - 挂起重投期间的 Stop / 撤单: 已经推过终态事件, 随后回来的响应若照常激活, 用户看到
     *    「已停止」而工具还在跑 —— 这种要把**当前所有**在飞的 start 一起隔离, 因为 Stop 的
     *    语义是"什么都别再跑"。
     */
    const quarantineLatestInFlightStart = (): void => {
      const seqs = [...inFlightStarts.keys()];
      const latest = seqs[seqs.length - 1];
      if (latest === undefined) return;
      const entry = inFlightStarts.get(latest);
      if (entry) entry.quarantined = true;
      armLateStartOrphanGuard();
    };
    /**
     * 标记当前所有在飞 start:这一轮已经由 Stop / 撤单推过终态, 它们的失败尾巴不得再推
     * 第二组终态事件。
     *
     * 挂在**每个请求的条目**上而不是一个标量: 两轮 send 先后被 Stop 且各自的 RPC 都还在飞
     * 时, 后一次会把标量覆盖掉 —— 先那次的 reject 于是又推一组终态, 而事件里不带 send 世代,
     * 下游可能把这份过期收口套到后一个 turn 上(review #844 codex P1)。条目随 endTurnStart
     * 一起删, 也不会泄漏。
     */
    const markInFlightStartsTerminallySettled = (): void => {
      for (const entry of inFlightStarts.values()) entry.terminalSettled = true;
    };
    const quarantineAllInFlightStarts = (): void => {
      if (inFlightStarts.size === 0) return;
      for (const entry of inFlightStarts.values()) entry.quarantined = true;
      armLateStartOrphanGuard();
    };
    /**
     * 被隔离的 start 也可能在响应之前先推回 turnStarted —— 那个 handler 只看
     * `turnStartFailedWithoutTurnId`, 不看登记表的 quarantined, 于是会把这个"已经判定不许
     * 运行"的 turn 正常激活, 工具在 Stop 之后继续跑(review #844 codex P1)。
     *
     * 语义上这两件事是同一类: "有一次 start 我们拿不到 id 却已经决定它不许活"。所以复用既有
     * 的通知级孤儿守卫, 让迟到的未知 started 走缓冲 / 墓碑 + interrupt 那条既有路径, 而不是
     * 在 turnStarted handler 里再加一份并行判定。
     */
    function armLateStartOrphanGuard(): void {
      turnStartFailedWithoutTurnId = true;
    }

    let closed = false;
    // A compact ACK only accepts the operation; its own native turn owns completion.
    // Keep it separate from user-send recovery so a failed compact cannot replay a
    // previous prompt or latch a context rollover.
    let manualCompact: {
      turnId: string | null;
      boundarySeen: boolean;
      cancelled: boolean;
      error?: Error;
      tokensBefore: number;
      estimatedTokensAfter?: number;
      resolve: (result: ManualCompactResult) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;
    function ownsManualCompact(turnId: string): boolean {
      if (!manualCompact || !turnId || completedTurnIds.has(turnId) || terminalErroredTurnIds.has(turnId)) return false;
      manualCompact.turnId ??= turnId;
      return manualCompact.turnId === turnId;
    }
    function finishManualCompact(error?: Error): void {
      const operation = manualCompact;
      if (!operation) return;
      manualCompact = null;
      clearTimeout(operation.timer);
      if (operation.turnId) {
        completedTurnIds.add(operation.turnId);
        compactingTurnIds.delete(operation.turnId);
        finalizeCodexGenerationTurn(translatorRt, operation.turnId);
      }
      isTurnInFlight = false;
      currentTurnId = null;
      resetUpstreamIdleForTurnEnd();
      clearReconnectStall();
      translatorRt.tokenSpeed.stop();
      flushUnsettledTurnUsageReceipt(operation.turnId ?? undefined);
      usageTracker.endTurn();
      settledTurnSegmentIds.clear();
      eventQueue.push({ type: 'status', data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false }, source: 'codex' });
      if (error) operation.reject(error);
      else operation.resolve(operation.boundarySeen ? {
        tokensBefore: operation.tokensBefore,
        estimatedTokensAfter: operation.estimatedTokensAfter,
      } : { noop: true });
    }
    function retireManualCompact(error: Error): void {
      finishManualCompact(error);
      void closeSessionHandle().catch((cleanupError: unknown) => {
        log.warn('failed to release Codex compact subscription', { error: String(cleanupError) });
      });
    }
    let subscriptionInvalidatedByTransport = false;
    let sessionHostForceRetired = false;
    let subscription: ThreadSubscription | null = null;
    let interactionResolver: InteractionResolver | null = null;
    // Kept across the internal plan implementation/revision turns. A later
    // explicit Session.send replaces it before turn/start.
    let activeTurnPermissionPolicy: TurnPermissionPolicy | null = null;
    let activeToolsDisabled = false;
    // Capability source choice belongs to the server-accepted turn that
    // carried it. A global "last send text" can be poisoned by a turn/start
    // that later fails, and can then unlock an unrelated surviving turn.
    const capabilitySelectionTextByTurnId = new Map<string, string>();
    /**
     * Descendant turns do not have their own user-facing selector. Their
     * capability choice is inherited from the root turn that spawned them.
     * Keep that choice by thread as well as by turn so a child can spawn a
     * grandchild after the root turn has already completed.
     */
    const capabilitySelectionTextByThreadId = new Map<string, string>();
    const descendantParentThreadByThreadId = new Map<string, string>();
    /**
     * Descendant notifications carry the child turn id, not the root turn that
     * spawned the child. Preserve that root ownership for the lifetime of the
     * handle so late child progress cannot attach itself to a newer root turn.
     */
    const rootTurnIdByDescendantThreadId = new Map<string, string>();
    /** A terminal child turn must not re-register tool provenance from late items. */
    const terminalDescendantTurnIds = new Set<string>();

    const propagateRootTurnToDescendants = (
      parentThreadId: string,
      rootTurnId: string,
      visited = new Set<string>(),
    ): void => {
      if (visited.has(parentThreadId)) return;
      visited.add(parentThreadId);
      for (const [childThreadId, parent] of descendantParentThreadByThreadId) {
        if (parent !== parentThreadId) continue;
        rootTurnIdByDescendantThreadId.set(childThreadId, rootTurnId);
        propagateRootTurnToDescendants(childThreadId, rootTurnId, visited);
      }
    };

    const descendantUpdateLifecycle = (
      descendantThreadId: string,
    ): Pick<AgentEvent, 'turnScope' | 'backgroundTurnStartedAt'> => {
      const rootTurnId = rootTurnIdByDescendantThreadId.get(descendantThreadId);
      if (
        rootTurnId
        && currentTurnId === rootTurnId
        && !completedTurnIds.has(rootTurnId)
        && !terminalErroredTurnIds.has(rootTurnId)
      ) {
        return {};
      }
      // Unknown ownership is safer as background: attaching it to the active
      // turn would mutate that turn's origin, attempt token, and watchdog. Its
      // missing start time also fails closed behind any later /clear boundary.
      return {
        turnScope: 'background',
        backgroundTurnStartedAt: rootTurnId
          ? turnOriginByTurnId.get(rootTurnId)?.startedAtMs ?? 0
          : 0,
      };
    };

    const propagateCapabilitySelectionToDescendants = (
      parentThreadId: string,
      visited = new Set<string>(),
    ): void => {
      if (visited.has(parentThreadId)) return;
      visited.add(parentThreadId);
      const selectionText = capabilitySelectionTextByThreadId.get(parentThreadId);
      if (selectionText === undefined) return;
      for (const [childThreadId, parent] of descendantParentThreadByThreadId) {
        if (parent !== parentThreadId) continue;
        // Descendants have no independent user selector. Keep their inherited
        // view in sync when the root accepts a later steer as well as when a
        // route is first registered.
        capabilitySelectionTextByThreadId.set(childThreadId, selectionText);
        propagateCapabilitySelectionToDescendants(childThreadId, visited);
      }
    };

    const bindCapabilitySelectionToDescendantTurn = (
      childThreadId: string,
      turnId: string | undefined,
    ): void => {
      if (!turnId || terminalDescendantTurnIds.has(turnId)) return;
      const selectionText = capabilitySelectionTextByThreadId.get(childThreadId);
      if (selectionText !== undefined) {
        capabilitySelectionTextByTurnId.set(turnId, selectionText);
      }
    };

    const bindRootCapabilitySelection = (turnId: string, selectionText: string): void => {
      capabilitySelectionTextByTurnId.set(turnId, selectionText);
      capabilitySelectionTextByThreadId.set(threadId, selectionText);
      propagateCapabilitySelectionToDescendants(threadId);
    };

    type PendingCapabilitySteer = {
      completion: Promise<void>;
      resolve: () => void;
    };
    const pendingCapabilitySteersByTurnId = new Map<string, Set<PendingCapabilitySteer>>();

    const appendCapabilitySelectionText = (turnId: string, selectionText: string): void => {
      if (!selectionText) return;
      capabilitySelectionTextByTurnId.set(
        turnId,
        [capabilitySelectionTextByTurnId.get(turnId) ?? '', selectionText]
          .filter(Boolean)
          .join('\n'),
      );
    };

    const recordAcceptedCapabilitySteer = (
      turnId: string,
      selectionText: string,
    ): void => {
      if (
        closed ||
        !isTurnInFlight ||
        currentTurnId !== turnId ||
        completedTurnIds.has(turnId) ||
        terminalErroredTurnIds.has(turnId)
      ) {
        return;
      }
      appendCapabilitySelectionText(turnId, selectionText);
      if (currentTurnId === turnId) {
        capabilitySelectionTextByThreadId.set(
          threadId,
          capabilitySelectionTextByTurnId.get(turnId) ?? '',
        );
        propagateCapabilitySelectionToDescendants(threadId);
      }
    };

    const registerPendingCapabilitySteer = (
      turnId: string,
      selectionText: string,
    ): ((accepted: boolean) => void) => {
      let resolve!: () => void;
      const entry: PendingCapabilitySteer = {
        completion: new Promise<void>((done) => {
          resolve = done;
        }),
        resolve: () => resolve(),
      };
      const entries = pendingCapabilitySteersByTurnId.get(turnId) ?? new Set();
      entries.add(entry);
      pendingCapabilitySteersByTurnId.set(turnId, entries);
      let settled = false;
      return (accepted) => {
        if (settled) return;
        settled = true;
        if (accepted) recordAcceptedCapabilitySteer(turnId, selectionText);
        entries.delete(entry);
        if (entries.size === 0) pendingCapabilitySteersByTurnId.delete(turnId);
        entry.resolve();
      };
    };

    const waitForPendingCapabilitySteers = async (turnId: string): Promise<boolean> => {
      // More than one direct caller can steer the same turn concurrently. A
      // controlled MCP request cannot be attributed to one steer RPC, so wait
      // until every steer that was already in flight has an authoritative ACK.
      while (true) {
        const entries = pendingCapabilitySteersByTurnId.get(turnId);
        if (!entries || entries.size === 0) break;
        await Promise.all([...entries].map((entry) => entry.completion));
      }
      return (
        !closed &&
        !completedTurnIds.has(turnId) &&
        !terminalErroredTurnIds.has(turnId)
      );
    };

    const abandonPendingCapabilitySteersForTurn = (turnId: string): void => {
      const entries = pendingCapabilitySteersByTurnId.get(turnId);
      if (!entries) return;
      pendingCapabilitySteersByTurnId.delete(turnId);
      for (const entry of entries) entry.resolve();
    };

    const abandonPendingCapabilitySteers = (): void => {
      for (const turnId of pendingCapabilitySteersByTurnId.keys()) {
        abandonPendingCapabilitySteersForTurn(turnId);
      }
    };
    const forceTurnConfirmation = (toolName: string, input: unknown): boolean => {
      const policy = activeTurnPermissionPolicy;
      if (!policy || mutablePermissionMode === 'bypassPermissions') return false;
      try {
        return policy.forceConfirmToolCall(toolName, input) === true;
      } catch (error) {
        log.error('turn permission policy threw -> force confirmation', {
          toolName,
          origin: policy.origin,
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
    };
    let stopRolloutPlanFallback: (() => void) | null = null;
    const seenRolloutPlanCallIds = new Set<string>();
    const latestPlanByTurn = new Map<string, TurnPlanUpdatedNotification['params']['plan']>();
    // 当前 session 的 one-shot tip 状态 (turn-start status 用):
    //  - displayed: id → 已展示次数 (≥ 该 tip 的 guarantees.length 时退出抽样池)
    //  - pity:      id → 自上次展示以来候选轮次 (pickTurnStartStatus 内部自增 / 触发保底)
    // /clear 等价于开新 session → 重建 handle → 状态自然清零, 无需额外重置。
    const oneShotTipState: OneShotState = { displayed: new Map(), pity: new Map() };

    /** Phase 3: mutable 配置, 下一个 turn/start 透传; resume 时也透传一次。 */
    let mutableModel = opts.model;
    /**
     * 运行时 provider 路由(会话创建时取 opts.providerId,setModel 可带新值覆盖)。
     * host 侧的 provider route 与它必须同步,窗口上限按 (provider, model) 解析。
     */
    let mutableProviderId: string | null | undefined = opts.providerId;
    let currentAutoReviewIntent: AutoReviewUserIntent = '';
    let autoReviewIntentInitialized = false;
    const autoReviewActionContext = createAutoReviewActionContext();
    const autoReviewContext = () => activeTurnPermissionPolicy?.autoReviewContext
      ?? (activeTurnPermissionPolicy?.origin.kind === 'im'
        ? { requesterAuthority: 'unknown' as const, source: 'direct' as const }
        : undefined);
    // Authorization belongs to the accepted input, not the foreground policy's lifetime.
    let currentAutoReviewAuthority: ReturnType<typeof autoReviewContext>;
    const priorAutoReviewIntent = () => !autoReviewIntentInitialized ? undefined : sameAutoReviewAuthority(currentAutoReviewAuthority, autoReviewContext()) ? currentAutoReviewIntent : '';
    const autoReviewDecisionCache = new Map<string, Promise<AutoReviewDecision>>();
    // A synthetic continuation is not new user input, so it must not move the reply the user answered.
    const setAutoReviewIntent = (content: AutoReviewUserIntent, source = { authority: currentAutoReviewAuthority }, newUserInput = true): void => {
      autoReviewActionContext.advance(typeof content !== 'string' && sameAutoReviewAuthority(currentAutoReviewAuthority, source.authority));
      if (newUserInput) autoReviewAgentText.beginUserInput();
      currentAutoReviewIntent = normalizeAutoReviewUserIntent(content);
      autoReviewIntentInitialized = true;
      currentAutoReviewAuthority = source.authority && { ...source.authority };
      autoReviewDecisionCache.clear();
    // 每条新用户消息 = 新一轮,提示重新武装。ErrorBanner 那份只活到下一条非 error 事件
    // (renderer 的 handleStreamEvent 会清 recoverableError),所以「整个会话只说一次」
    // 会让用户在后续轮次里完全看不到;改为每轮至多一条 —— 不刷屏,又保证每一轮遇到时
    // 都有机会看见。持久呈现需要一条真正的会话级 notice 通道,见 issue 外推。
      autoReviewUnavailableNotice.reset();
      autoReviewConfirmUndeliveredNotice.reset();
    };
    // 「自动审核不可用」的会话级一次性提示(issue #1574);与 Claude / Pi 同口径,走既有的
    // 非终止 error 事件 + `[CODE]` 约定,不新增事件类型。
    const emitAutoReviewRuntimeNotice = (message: string): void => {
      eventQueue.push({
        type: 'error',
        data: { message, isTerminal: false },
        source: 'codex',
      });
    };
    const autoReviewUnavailableNotice = createAutoReviewUnavailableNotice(emitAutoReviewRuntimeNotice);
    const autoReviewConfirmUndeliveredNotice =
      createAutoReviewConfirmUndeliveredNotice(emitAutoReviewRuntimeNotice);
    /**
     * 用于**目录查找**的模型 id —— 与 mutableModel(送上游的 wire 值)刻意分开。
     *
     * server 的 thread/settings/updated 会把请求的 id 规范化后回带(实测:`gpt-5.4` →
     * `gpt-5.4-codex`),那个变体在产品目录里并不存在。窗口上限是按目录条目精确查的,
     * 若拿 wire 值去查就查不到、于是不再收敛,虚高的上报值原样留下。
     *
     * 所以只有「用户选的模型」和「'gpt-5' 哨兵被解析成真实模型」这两种情况更新它;
     * server 的 wire 规范化只动 mutableModel。
     */
    let mutableCatalogModel: string | undefined = opts.model;
    // Only a task that never stored an effort may fall through to the catalog
    // default (`high`). Restoring a task passes the persisted level in
    // opts.effort, including the empty no-effort sentinel; a missing field is
    // the one case that still means "never chosen".
    // hasSelectedEffort is that distinction: the catalog default still fills
    // mutableEffort so the parent turn keeps its old behavior, but it must not
    // be registered as the parent's reasoning level. The host stamps whatever
    // is registered onto this thread's smart subagent routes, which would
    // override a subagent's own low and make "never stored" look chosen.
    let hasSelectedEffort = opts.effort !== undefined;
    let mutableEffort: Effort | null = opts.effort ?? 'high';
    const currentWireEffort = () =>
      clampEffortForCodex(hosted ? (mutableCatalogModel ?? mutableModel) : mutableModel, mutableEffort);
    let mutablePermissionMode: PermissionMode =
      hardReadOnly ? 'ask' : opts.permissionMode ?? 'ask';
    let mutableLibraryRoot: string | null | undefined = opts.remoteHostId || hardReadOnly ? undefined : (opts[LIBRARY_READ_ROOT] ?? undefined);
    let mutableExtraDirs = [...(opts.extraDirs ?? [])];
    let mutableWritableDirs = hardReadOnly ? [] : [...(opts.writableDirs ?? [])];
    let autoReviewDirectoryGeneration = 0;
    let reviewReadGrants: Awaited<ReturnType<typeof buildReviewReadGrants>> = [];
    if (hardReadOnly) {
      const readPaths = reviewMode ? (opts.reviewReadPaths ?? []) : (opts.extraDirs ?? []);
      try {
        if (process.platform === 'win32') {
          if ([opts.workingDir, ...readPaths].some((candidate) => !isWindowsReviewLocalPath(candidate, opts.workingDir))) {
            throw new Error('Windows Cindy Review requires local drive paths; UNC shares, device paths and alternate data streams are not supported. Use a local copy before retrying Review.');
          }
        }
        reviewReadGrants = await buildReviewReadGrants(opts.workingDir, readPaths);
        if (process.platform === 'win32' && reviewReadGrants.some((grant) => !isWindowsReviewLocalPath(grant.realPath, opts.workingDir))) {
          throw new Error('Windows Cindy Review requires evidence paths that resolve to a local drive. Use a local copy before retrying Review.');
        }
      } catch (error) {
        // Codex app-server has not been contacted before review grants are validated.
        throw new AgentStartupStoppedError(error);
      }
    }
    const reviewReadPaths = reviewReadGrants.map((grant) => grant.realPath);
    const reviewReadDirectories = new Set(
      reviewReadGrants.filter((grant) => grant.directory).map((grant) => grant.realPath),
    );
    // Named profiles defined through thread/start.config are thread-local. Codex
    // 0.145.0 cannot resolve that thread-local definition when the selector is
    // repeated on turn/start, so remember whether the thread is already using
    // the currently selected Cindy workspace profile (Review or read-only references).
    let workspacePermissionProfileActive = false;
    let workspacePermissionProfileFingerprint: string | null = null;
    // A fresh thread/start has no rollout yet, so thread/resume fails until a
    // turn/start may have crossed the server acceptance boundary. Once a turn
    // was attempted, prefer resume before replacing the thread; "no rollout"
    // is the only safe proof that the thread is still unused.
    let threadMayHaveRollout = false;
    // 计划模式(与 permissionMode 正交, **一次性选择**): mutablePlanMode 是 UI 勾选的
    // "武装"态 —— send 消耗它并立即 emit plan_mode_changed(false) 让勾选熄灭;
    // 本轮「计划 → 审阅 → 修订/批准」循环由 planCycleActive 承载:
    // 修订 turn 保持 plan, 批准/取消/计划轮空跑(没产出计划)/turn 失败都会结束循环。
    let mutablePlanMode = !hardReadOnly && opts.planMode === true;
    let planCycleActive = false;
    let currentTurnPlanModeActive = false;
    let pendingTurnStartPlanMode: boolean | null = null;
    // collaborationMode 是 sticky 语义 — 线程一旦进过 plan, 退出后必须持续显式发
    // default 复位, 否则 server 端停留在 plan 模式。
    let threadTouchedPlanMode = false;
    let planModeDefaultMarkerNeeded = false;
    // 当前 plan turn 流出的 proposed plan 文本 (plan item / <proposed_plan> 块)。
    let proposedPlanText: string | null = null;
    const endPlanCycleAfterPreStartFailure = (reason: string): void => {
      if (!planCycleActive) return;
      planCycleActive = false;
      proposedPlanText = null;
      currentTurnPlanModeActive = false;
      pendingTurnStartPlanMode = null;
      log.debug(`${reason} during plan cycle — plan cycle ends`);
    };
    // plan_review requestId 去重序号 (同一 turn 理论上只有一个 plan item, 防御性加序号)。
    let planReviewSeq = 0;
    // Undefined preserves app-server defaults; null selects standard; strings select a speed tier.
    let requestedServiceTier: ServiceTier | null | undefined =
      opts.fastMode === undefined ? undefined : opts.fastMode === 'ultrafast' ? 'ultrafast' : opts.fastMode ? 'fast' : null;
    // Read at every native request boundary, including resume, retries and autonomous continuations.
    const serviceTierState = {
      get value(): ServiceTier | null | undefined {
        return opts.fastModePolicy?.isAllowed() === false ? null : requestedServiceTier;
      },
      set value(tier: ServiceTier | null | undefined) {
        requestedServiceTier = opts.fastModePolicy?.isAllowed() === false ? null : tier;
      },
    };
    // Older async thread start/resume responses must not overwrite a newer
    // Fast mode choice made while the request was in flight.
    let serviceTierMutationGeneration = 0;
    const vo: Record<string, unknown> = { ...(opts.vendorOptions ?? {}) };
    const sessionDynamicTools = [
      // Windows Review requires 0.156+ and exposes flat function tools. The legacy
      // ordinary provider gate concerns namespace tools, not these scoped reads.
      ...(hardReadOnly && process.platform === 'win32' ? REVIEW_READ_TOOLS : []),
      ...(!hardReadOnly && !opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly && shouldRegisterAskUserDynamicTool(opts) ? [ASK_USER_DYNAMIC_TOOL] : []),
    ];
    const accountProviderId = this.deps.isCodexAccountProvider?.(opts.providerId) ? opts.providerId! : undefined;
    const nativeSubscriptionAccount = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
    nativeSubscriptionAccount?.assertCurrent();
    const accountSessionHost = !opts.remoteHostId && (nativeSubscriptionAccount !== undefined || accountProviderId !== undefined || this.deps.isolateCodexAccountSessions === true);
    if (opts.remoteHostId && accountProviderId) throw new Error('This Codex account belongs to the local device');
    const startupRouteSignal = this.routeResolutionAbort.signal;
    let routeSelection = opts.remoteHostId
      ? { policy: 'legacy-shared' as const, isCurrent: () => true }
      : await this.resolveLocalAuthSelection(opts.providerId, opts.model);
    const requestedCredentialMode = opts.remoteHostId
      ? undefined
      : accountProviderId ? 'oauth-bearer' : resolveAgentCredentialMode({
          agentKind: 'codex',
          providerId: opts.providerId,
          model: opts.model,
        });
    let localAuthPolicy = routeSelection.policy;
    let credentialMode = requestedCredentialMode
      ?? (localAuthPolicy === 'isolated' ? 'provider-oauth' : undefined);
    const resolveCodexThreadContextWindow = this.deps.resolveCodexThreadContextWindow;
    let initialCustomContextWindow = !reviewMode
      ? mutableContextWindowBudget ?? await resolveCodexThreadContextWindow?.(opts.providerId, opts.model) ?? null
      : null;
    // A route-specific Fast declaration cannot follow the model to another connection.
    const customContextCatalogIdentity = (
      providerId: string | null | undefined,
      model: string,
      contextWindow: number | null,
    ): string | null =>
      typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
        ? JSON.stringify([
          model, Math.floor(contextWindow),
          !opts.remoteHostId && this.deps.needsCodexFastCatalog?.(providerId, model) ? providerId ?? '' : null,
        ])
        : null;
    let initialCustomContextCatalogIdentity = customContextCatalogIdentity(
      opts.providerId,
      opts.model,
      initialCustomContextWindow,
    );
    // SSH shares a daemon across tasks; its context settings belong to each
    // thread/start or thread/resume config, never a local single-session host.
    let usesCustomContextHost = !opts.remoteHostId && initialCustomContextCatalogIdentity !== null;
    const resolveModelSwitchCatalogIdentity = async (
      newModel: string,
      setOpts?: { providerId?: string | null; contextWindowBudget?: number | null },
    ): Promise<string | null> => {
      const providerId = setOpts && Object.hasOwn(setOpts, 'providerId')
        ? setOpts.providerId
        : mutableProviderId;
      const nextBudget = setOpts?.contextWindowBudget !== undefined
        ? setOpts.contextWindowBudget
        : mutableContextWindowBudget;
      const contextWindow = reviewMode
        ? null
        : nextBudget ?? await resolveCodexThreadContextWindow?.(providerId, newModel) ?? null;
      return customContextCatalogIdentity(providerId, newModel, contextWindow);
    };
    const modelSwitchRequiresRebuild = async (
      newModel: string,
      setOpts?: { providerId?: string | null },
    ): Promise<boolean> => {
      const nextProvider = setOpts && Object.hasOwn(setOpts, 'providerId') ? setOpts.providerId : mutableProviderId;
      if (nativeSubscriptionAccount && nextProvider !== opts.providerId) return true;
      if ((this.deps.isCodexAccountProvider?.(nextProvider) ? nextProvider : undefined) !== accountProviderId) return true;
      for (let attempt = 0; ; attempt++) {
        const selection = opts.remoteHostId ? null : await this.resolveLocalAuthSelection(
          setOpts && Object.hasOwn(setOpts, 'providerId') ? setOpts.providerId : mutableProviderId,
          newModel,
        );
        const catalogIdentity = await resolveModelSwitchCatalogIdentity(newModel, setOpts);
        if (!selection || selection.isCurrent()) {
          return catalogIdentity !== initialCustomContextCatalogIdentity
            || (selection !== null && selection.policy !== localAuthPolicy);
        }
        if (attempt >= 7) throw new CodexRouteSelectionChangedError('Codex route changed repeatedly during model switch');
      }
    };
    // 受邀者：CODEX_HOME 换成远程 Agent 运行根下的受邀者目录(本机用户的 AGENTS.md、配置、技能与
    // 历史都不在这里)。登录经既有的 token 桥从本机只读取得，受邀者目录用 ephemeral 凭证存储，
    // 不复制也不在这里刷新本机的 auth.json；也不按 id 到本机的 Codex 历史里查找线程。
    const localToolCatalog = opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly
      ? await this.deps.prepareCodexHostToolCatalog?.(opts.model ?? '', initialCustomContextWindow) : undefined;
    if (opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly && !localToolCatalog) throw new Error('Host-owned conversations require an isolated native tool catalog.');
    const localClient = opts[LOCAL_AGENT_CLIENT];
    const localApplicationHome = localClient?.storageDirectory
      ? path.join(localClient.storageDirectory, 'native-history')
      : localToolCatalog ? path.join(path.dirname(localToolCatalog), 'native-history') : undefined;
    if (localApplicationHome) await fs.mkdir(localApplicationHome, {recursive:true,mode:0o700});
    const guestCodexHome = hosted && hostedGuest && hosted.guestHome
      ? path.join(hosted.guestHome, 'codex')
      : undefined;
    if (guestCodexHome) await fs.mkdir(guestCodexHome, { recursive: true, mode: 0o700 });
    const sessionStorage = localApplicationHome
      ? {historyHome:localApplicationHome,sqliteHome:localApplicationHome}
      : guestCodexHome
      ? { historyHome: guestCodexHome, sqliteHome: guestCodexHome }
      : !opts.remoteHostId && opts.resumeSessionId
        ? await this.deps.resolveCodexThreadStorage?.(opts.resumeSessionId)
        : undefined;
    const sessionSqliteHome = sessionStorage?.sqliteHome;
    const companionEnvironment = opts.botRuntimeProfile && !opts.remoteHostId && sid
      ? await this.deps.resolveSessionEnvironment?.(sid) : undefined;
    const resolveSessionHostKey = (): string => localSessionHostIdentity({
      sessionId: sid, remoteHostId: opts.remoteHostId, accountSessionHost, accountProviderId,
      reviewMode, customContext: usesCustomContextHost, storage: sessionStorage, policy: localAuthPolicy,
      environmentIdentity: companionEnvironment?.identity,
      ...(guestCodexHome ? { guestSession: true } : {}),
    }) + (nativeSubscriptionAccount ? `:subscription:${nativeSubscriptionAccount.id}` : '')
      + (localToolCatalog ? `:host-tools-only:${opts.model ?? ''}` : '');
    let currentHostKey = resolveSessionHostKey();
    let releaseHostBindingLease: (() => void) | null = null;
    const acquireHostBindingLeaseIfNeeded = (): void => {
      if (opts.remoteHostId || releaseHostBindingLease) return;
      releaseHostBindingLease = this.acquireHostSessionBindingLease(currentHostKey);
    };
    const releaseHostBindingLeaseIfNeeded = (): void => {
      const release = releaseHostBindingLease;
      releaseHostBindingLease = null;
      release?.();
    };
    const getSessionHost = async (): Promise<AppServerHost> => {
      if (opts.remoteHostId) return await this.getHost(opts.remoteHostId, credentialMode);
      // 本地会话先等已有 credential switch 完成，再占用 startup reservation。否则
      // session 已拿到旧 host、但尚未 thread/start 订阅时，credential 切换看不到它。
      await awaitCodexRouteSelection(this.waitForHostCredentialModeSwitch(currentHostKey), startupRouteSignal);
      startupRouteSignal.throwIfAborted();
      if (!routeSelection.isCurrent()) throw new CodexRouteSelectionChangedError();
      acquireHostBindingLeaseIfNeeded();
      return await this.getHost(opts.remoteHostId, credentialMode, {
        nativeSubscriptionAccount,
        ...(localToolCatalog ? {keyOverride:currentHostKey,localToolCatalog} : {}),
        ...(companionEnvironment ? { keyOverride: currentHostKey } : {}),
        ...(accountProviderId ? { providerId: accountProviderId } : {}),
        ...(sessionSqliteHome ? { sqliteHome: sessionSqliteHome } : {}),
        ...(sessionStorage ? { historyHome: sessionStorage.historyHome } : {}),
        ...(accountSessionHost || reviewMode || usesCustomContextHost || sessionSqliteHome ? { keyOverride: currentHostKey } : {}),
        ignoreBindingLeases: 1,
        routeIsCurrent: () => { companionEnvironment?.assertCurrent?.(); return routeSelection.isCurrent(); },
        routeSignal: startupRouteSignal,
        ...(localAuthPolicy === 'isolated' || reviewMode || usesCustomContextHost
          ? { keyOverride: currentHostKey }
          : {}),
        ...(localAuthPolicy === 'isolated' ? { localAuthPolicy } : {}),
        ...(guestCodexHome && guestProviderId ? { deviceHostedGuestProviderId: guestProviderId, deviceHostedGuestSessionId: sid, deviceHostedGuestModelIds: hosted?.guestProvider?.modelIds } : {}),
        ...(reviewMode
          ? {
              hostPurpose: 'review' as const,
              ...(opts.fastMode && this.deps.needsCodexFastCatalog?.(opts.providerId, opts.model)
                ? { customContextModel: opts.model, customContextProviderId: opts.providerId }
                : {}),
            }
          : usesCustomContextHost
            ? {
                hostPurpose: 'custom-context' as const,
                customContextModel: opts.model,
                customContextWindow: initialCustomContextWindow ?? undefined,
                customContextProviderId: opts.providerId,
              }
            : {}),
      });
    };
    const host = await (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await getSessionHost();
        } catch (error) {
          releaseHostBindingLeaseIfNeeded();
          startupRouteSignal.throwIfAborted();
          if (!(error instanceof CodexRouteSelectionChangedError)) throw error;
          if (!error.retryable || attempt >= 7) {
            throw new CodexRouteSelectionChangedError('Codex route changed repeatedly during host preparation', false);
          }
          routeSelection = await this.resolveLocalAuthSelection(opts.providerId, opts.model);
          localAuthPolicy = routeSelection.policy;
          credentialMode = requestedCredentialMode ?? (localAuthPolicy === 'isolated' ? 'provider-oauth' : undefined);
          initialCustomContextWindow = !reviewMode
            ? await resolveCodexThreadContextWindow?.(opts.providerId, opts.model) ?? null : null;
          initialCustomContextCatalogIdentity = customContextCatalogIdentity(opts.providerId, opts.model, initialCustomContextWindow);
          usesCustomContextHost = initialCustomContextCatalogIdentity !== null;
          currentHostKey = resolveSessionHostKey();
        }
      }
    })();
    const hostGeneration = this.hostGenerations.get(currentHostKey) ?? 0;
    const capturedHostWasRegistered = this.hosts.get(currentHostKey) === host;
    const retireSingleSessionHost = async (throwOnShutdownFailure = accountSessionHost): Promise<void> => {
      if (!reviewMode && !usesCustomContextHost && !accountSessionHost && !sessionSqliteHome) return;
      const purpose = reviewMode ? 'Review' : accountSessionHost ? 'account' : 'custom context';
      const reason = `Cindy ${purpose} host is single-session`;
      await this.retireHostKey(currentHostKey, reason, {
        failIfActive: true,
        logPrefix: `codex ${purpose.toLowerCase()} host cleanup`,
        ...(capturedHostWasRegistered ? { expectedHost: host } : {}),
        expectedGeneration: hostGeneration,
        throwOnShutdownFailure,
      }).catch((error) => {
        if (throwOnShutdownFailure) throw error;
        log.warn(`${purpose} host retire failed`, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    if (usesCustomContextHost || accountSessionHost || guestCodexHome) {
      registerFailedCustomContextStartupCleanup(async () => {
        releaseHostBindingLeaseIfNeeded();
        await retireSingleSessionHost(true);
        // retireHostKey may skip an already-replaced generation, or preserve a
        // shutdown error for retry. Only confirmed retirement of our captured
        // host may authorize releasing this startup's workdir guard.
        if (host.activeSubscriptions > 0) throw new Error('Codex startup cleanup cannot retire a host with another active task');
        await host.retire('Codex isolated startup failed', { throwOnTransportError: true });
      });
    }
    startup.cleanup = async () => {
      releaseHostBindingLeaseIfNeeded();
      const retiring = this.retiringHosts.get(currentHostKey);
      if (retiring?.host === host) await this.beginHostRetirement(currentHostKey, host, 'unsubmitted startup stopping');
      if (this.hosts.get(currentHostKey) === host && this.hostActiveUseCount(currentHostKey, host) === 0) {
        await this.retireHostKey(currentHostKey, 'Codex startup route changed before thread submission', {
          failIfActive: true, logPrefix: 'codex unsubmitted startup cleanup',
          expectedHost: host, expectedGeneration: hostGeneration, throwOnShutdownFailure: true,
        });
      }
    };
    const connectionId = host.getConnectionId();
    // JSON-RPC IDs are connection-local (often 0). Desktop indexes interaction
    // requests across sessions, so never expose a raw server ID as a UI ID.
    const serverInteractionId = (requestId: string | number): string =>
      `codex:${connectionId}:${String(requestId)}`;
    const isCurrentHost = (): boolean => {
      if (sessionHostForceRetired) return false;
      const currentHost = this.hosts.get(currentHostKey);
      if ((this.hostGenerations.get(currentHostKey) ?? 0) !== hostGeneration) return false;
      return capturedHostWasRegistered ? currentHost === host : currentHost === undefined;
    };
    const staleHostError = (operation: string): Error =>
      new Error(`Codex session expired because its app-server was replaced before ${operation}; restart the session`);
    const assertCurrentHost = (operation: string): void => {
      if (!startup.threadDispatched) {
        startup.signal.throwIfAborted();
        if (!routeSelection.isCurrent()) throw new CodexRouteSelectionChangedError();
      }
      if (isCurrentHost()) return;
      log.warn('codex session handle rejected after app-server replacement', {
        operation,
        hostKey: currentHostKey,
        credentialMode: credentialMode ?? 'fallback',
      });
      throw staleHostError(operation);
    };
    const skipIfStaleHost = (operation: string): boolean => {
      if (isCurrentHost()) return false;
      log.warn('codex session handle ignored after app-server replacement', {
        operation,
        hostKey: currentHostKey,
        credentialMode: credentialMode ?? 'fallback',
      });
      return true;
    };
    let customProviderThreadConfig: Record<string, unknown> = {};
    const hostUsesCodexProxy = host.isCodexProxyActive();

    // Codex 只按 model provider 的 name="OpenAI" 判断远程压缩能力。Cindy 先按
    // 产品来源 + openai-codex/* / codex/* 模型做语义路由，再选择同一 app-server 内固定 HTTP 的 identity。
    const cindyProviderRemoteCompactionRequested = isCindyProviderCodexRemoteCompactionRoute({
      providerId: mutableProviderId,
      model: mutableModel,
    });
    const independentSubagentRoute = host.getSubagentRoute?.();
    // 独立 Subagent 只在 proxy 层改写 Provider/model，Codex child thread 仍继承 root
    // 的 model provider identity。若 child 不是同一 Cindy Codex 后端，给 root 打开
    // remote compaction 会让 child 也错误调用不兼容上游；该组合保持本地压缩。
    const cindyProviderRemoteCompactionCompatible = (
      !independentSubagentRoute || isCindyProviderCodexRemoteCompactionRoute({
        providerId: independentSubagentRoute.providerId,
        model: independentSubagentRoute.catalogModel,
      })
    );
    const cindyProviderRemoteCompaction =
      cindyProviderRemoteCompactionRequested && cindyProviderRemoteCompactionCompatible;
    const threadCredentialFamily =
      credentialMode ?? this.hostEffectiveCredentialModes.get(currentHostKey);
    const customProviderModelProvider = opts.remoteHostId
      ? null
      : host.getCustomProviderModelProviderId?.(mutableProviderId, mutableCatalogModel);
    const customProviderThreadPolicy = opts.remoteHostId
      ? { dynamicIdentity: false, disableSubagents: false, disableModelOverrides: false }
      : host.getCustomProviderThreadPolicy?.(mutableProviderId, mutableCatalogModel) ?? {
          dynamicIdentity: false,
          disableSubagents: false,
          disableModelOverrides: false,
        };
    if (customProviderThreadPolicy.dynamicIdentity) {
      customProviderThreadConfig = {
        web_search: 'disabled',
        'features.standalone_web_search': false,
        ...(customProviderThreadPolicy.disableSubagents
          ? {
              'features.multi_agent': false,
              'features.multi_agent_v2': false,
              'agents.enabled': false,
            }
          : customProviderThreadPolicy.disableModelOverrides
            ? { 'features.multi_agent_v2.expose_spawn_agent_model_overrides': false }
            : {}),
      };
    }
    let threadModelProvider = opts.remoteHostId
      ? undefined
      : customProviderModelProvider
        ? customProviderModelProvider
        : cindyProviderRemoteCompaction
          ? host.getCindyRemoteCompactionProviderId?.() ?? undefined
          : threadCredentialFamily === 'oauth-bearer'
            ? host.getRemoteCompactionProviderId?.() ?? host.getDefaultModelProviderId?.()
            : host.getDefaultModelProviderId?.();

    // Apply the explicit preference before native initialization to avoid starting
    // a remote identity only to restart it as summary for the same new task.
    const localSummaryProvider = opts.remoteHostId ? null : host.getLocalCompactionProviderId?.();
    const serverCompactionPreference = opts.remoteHostId || hostedGuest
      ? null : this.deps.getCodexServerCompactionPreference?.() ?? null;
    // Only replace an existing remote-compaction identity. Custom provider identities
    // already use native local compaction and must retain their routing/auth policy.
    if (serverCompactionPreference === false && localSummaryProvider && threadModelProvider
      && (threadModelProvider === host.getRemoteCompactionProviderId?.()
        || threadModelProvider === host.getCindyRemoteCompactionProviderId?.())) {
      threadModelProvider = localSummaryProvider;
    }

    let initResp: Awaited<ReturnType<AppServerHost['ensureStarted']>>;
    let refreshedSkills: Awaited<ReturnType<CodexAgent['listSkillsForHost']>> | undefined;
    try {
      assertCurrentHost('initialize');
      await host.selectModelProvider?.(threadModelProvider);
      // 直调也必须有上界 (codex R13 P1): 冷启动 / transport 重建时
      // bootstrap 挂死 (远端 daemon 无响应 / SSH 通道死) 会让 startSession
      // 永不返回, UI 无限卡初始化 — 与 request() 的 startup deadline 同款。
      initResp = await host.ensureStartedWithTimeout(CRITICAL_THREAD_RPC_TIMEOUT_MS, 'startSession initialize');
      assertCurrentHost('initialize');
      // 受邀者不把本机用户的托管技能投影进 CODEX_HOME(受邀者目录里也不放本机用户的技能)。
      if (!opts.remoteHostId && this.deps.prepareCodexSkills && !hostedGuest) {
        if (!initResp.codexHome) throw new Error('Codex did not report its local Skill home');
        await this.deps.prepareCodexSkills(initResp.codexHome);
        assertCurrentHost('Skill projection refresh');
        // app-server outlives threads; refreshing files alone leaves its cached
        // catalog available to the next thread after a plugin is disabled.
        const refreshed = await this.listSkillsForHost(host, opts.workingDir, true, CRITICAL_THREAD_RPC_TIMEOUT_MS);
        refreshedSkills = refreshed;
        if (botSkillGrants !== undefined) {
          const unscopedError = refreshed.errors.find(error => !error.path);
          if (unscopedError) throw new Error(unscopedError.message);
          refreshedBotSkillConfig = buildCodexBotSkillConfigOverrides(isolatedBotProfile(opts.botRuntimeProfile)?.skillPolicy, {
            grants: botSkillGrants,
            skills: [...refreshed.skills, ...refreshed.errors.flatMap(error =>
              error.path ? [{ path: error.path, enabled: false }] : [])],
          });
        }
        assertCurrentHost('Skill catalog reload');
      }
    } catch (error) {
      releaseHostBindingLeaseIfNeeded();
      // Exhaustion/cancellation of native startup is terminal for this request;
      // a simultaneous route change must not multiply the three-process budget.
      if (error instanceof CodexNativeInitializationStoppedError) throw error;
      // A provider transaction may close initialize while no thread exists yet.
      // Preserve route reselection instead of surfacing the transport's close error.
      assertCurrentHost('initialize failed');
      throw error;
    }
    const sessionCodexHome = initResp.codexHome ?? null;
    if (initResp.codexHome && !accountProviderId && !nativeSubscriptionAccount && !sessionStorage) this.codexHome = initResp.codexHome;
    // reviewer 路由的凭证模式判定: 远程 daemon 用的是 auth sync 推过去的
    // 同一份订阅凭证, reviewer 调用发生在 daemon 本地 — 订阅下走 daemon →
    // chatgpt.com 直连, 与本地订阅同构 (远端出网由用户网络或 agent-proxy
    // 隧道保障)。resolveAgentCredentialMode 只看 providerId/model, 远程同样
    // 可判; 默认远程 session (无 providerId + 无前缀 model) 解析不出时,
    // 兜底用 host 创建时登记的 effective mode (auth fallback 的实际钥匙 —
    // 订阅即 oauth-bearer), 与本地默认 session 的兜底链对齐 (codex R17 P1)。
    // 远程订阅与本地订阅同等启用 (#667 的远程一律回退是隧道方案缺位时的
    // 保守, 隧道落地后放开)。
    const sessionCredentialMode = opts.remoteHostId
      ? resolveAgentCredentialMode({
          agentKind: 'codex',
          providerId: opts.providerId,
          model: opts.model,
        }) ?? this.hostEffectiveCredentialModes.get(currentHostKey)
      : credentialMode ?? this.hostEffectiveCredentialModes.get(currentHostKey);
    const approvalsReviewerProtocolSupported =
      supportsCodexApprovalsReviewerProtocol(initResp.userAgent);
    const codexBrowserUseProvisioned = host.isCodexBrowserUseAvailable();
    const hostCapabilityRoutingPolicy =
      await this.deps.resolveCapabilityRouting?.({
        workingDir: opts.workingDir,
        remoteHostId: opts.remoteHostId,
        vendorOptions: vo,
        codexBrowserUseProvisioned,
        codexBrowserUseVersion: host.getCodexBrowserUseVersion(),
        ensureCodexBrowserUseReady: async () => {
          if (!codexBrowserUseProvisioned) return false;
          for (let attempt = 0; attempt < CODEX_BROWSER_USE_READINESS_PROBE_ATTEMPTS; attempt++) {
            if (await host.waitForMcpTool('node_repl', 'js', {
              timeoutMs: CODEX_BROWSER_USE_READINESS_PROBE_TIMEOUT_MS,
            })) {
              return true;
            }
          }
          return false;
        },
      }) ?? this.deps.capabilityRouting;
    assertCurrentHost('capability routing resolution');
    const capabilityRoutingPolicy = buildCodexSessionCapabilityRoutingPolicy(
      hostCapabilityRoutingPolicy,
      {
        // Remote Codex does not receive the local Cindy MCP bridge. Keep
        // compatibility restrictions, but do not disable a remote capability
        // in favor of a replacement that only exists on the local host.
        cindyHostReplacementsAvailable: !opts.remoteHostId,
      },
    );
    let capabilityRoutingConfig = buildCodexCapabilityConfigOverrides(
      capabilityRoutingPolicy,
      {
        // Remote Codex uses its own isolated CODEX_HOME. Cindy currently
        // prepares provenance-preserving plugin overlays only in the local
        // home, so remote explicit-only harness plugins must fail closed.
        isolatedPluginOverlays: !opts.remoteHostId,
      },
    );
    const capabilityRoutingProtocolSupported =
      supportsCodexCapabilityRoutingProtocol(initResp.userAgent);
    if (hardReadOnly && !capabilityRoutingProtocolSupported) {
      releaseHostBindingLeaseIfNeeded();
      throw new Error(
        `Cindy Review requires Codex app-server 0.145.0 or newer for plugin and Skill isolation (current: ${initResp.userAgent ?? 'unknown'})`,
      );
    }
    // Local custom providers without a scoped runtime home use a control-plane
    // host so skills/list cannot reload a reused ChatGPT OAuth session host.
    // A scoped home (including guests) or a remote daemon owns its own catalog.
    // See: https://github.com/makecindy/cindy/issues/3467
    const skillDiscoveryHostKey = !opts.remoteHostId && !sessionStorage && sessionCredentialMode === 'provider-oauth'
      ? codexLocalAuthHostIdentity(localControlPlaneHostKey('provider-oauth'), 'isolated')
      : null;
    const listSessionSkills = async (
      timeoutMs?: number,
      startupCatalog?: typeof refreshedSkills,
      reloadOnMiss?: (skills: SkillMetadata[]) => boolean,
    ) => {
      const list = async (discoveryHost: AppServerHost, assertCurrent: () => void, catalog?: typeof refreshedSkills) => {
        assertCurrent();
        const first = catalog ?? await this.listSkillsForHost(discoveryHost, opts.workingDir, false, timeoutMs);
        assertCurrent();
        if (!reloadOnMiss?.(first.skills)) return first;

        const refreshed = await this.listSkillsForHost(discoveryHost, opts.workingDir, true, timeoutMs);
        assertCurrent();
        return refreshed;
      };
      assertCurrentHost('Skill discovery');
      if (skillDiscoveryHostKey === null) {
        // Reuse the force-reloaded catalog just fetched on this same host and
        // cwd right after prepareCodexSkills, avoiding a duplicate skills/list RPC.
        return list(host, () => assertCurrentHost('Skill discovery'), startupCatalog);
      }
      const skillDiscoveryHost = await this.getHost(undefined, 'provider-oauth', {
        keyOverride: skillDiscoveryHostKey,
        localAuthPolicy: 'isolated',
        hostPurpose: 'control-plane',
      });
      const skillDiscoveryHostGeneration = this.hostGenerations.get(skillDiscoveryHostKey) ?? 0;
      const assertCurrentSkillDiscoveryHost = (): void => {
        assertCurrentHost('Skill discovery');
        if (
          this.hosts.get(skillDiscoveryHostKey) === skillDiscoveryHost
          && (this.hostGenerations.get(skillDiscoveryHostKey) ?? 0) === skillDiscoveryHostGeneration
        ) return;
        log.warn('codex Skill discovery rejected after control-plane host replacement', {
          hostKey: skillDiscoveryHostKey,
          credentialMode: sessionCredentialMode,
        });
        throw new Error('Codex Skill discovery expired because its control-plane app-server was replaced');
      };
      return list(skillDiscoveryHost, assertCurrentSkillDiscoveryHost);
    };
    if (requiresCodexCapabilitySkillDiscovery(capabilityRoutingPolicy)) {
      try {
        const { skills, errors } = await listSessionSkills(CRITICAL_THREAD_RPC_TIMEOUT_MS, refreshedSkills);
        capabilityRoutingConfig = {
          ...capabilityRoutingConfig,
          ...buildCodexCapabilitySkillConfigOverrides(capabilityRoutingPolicy, [
            ...skills,
            // A malformed restricted Skill may be absent from `skills` while
            // its concrete SKILL.md path is still reported here. Disable that
            // path too instead of failing open on a catalog parse error.
            ...errors.flatMap((error) =>
              error.path ? [{ path: error.path, enabled: true }] : [],
            ),
          ]),
        };
      } catch (error) {
        releaseHostBindingLeaseIfNeeded();
        if (error instanceof CodexRouteSelectionChangedError) throw error;
        throw new Error(
          `Cannot start Codex safely because Cindy could not inspect restricted Codex Skills: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (hardReadOnly || opts[LOCAL_AGENT_CLIENT]) {
      try {
        assertCurrentHost('local capability isolation');
        // Native execution retains its project Skills and installed native plugins.
        // Only the automatically inherited credential-bearing MCP connections are excluded.
        const nativeClient = opts[LOCAL_AGENT_CLIENT] && !opts[LOCAL_AGENT_CLIENT]!.hostToolsOnly;
        const reviewCapabilityConfig = await this.buildLocalCapabilityIsolationConfig(host, opts.workingDir, nativeClient
          ? { skill: () => true, plugin: () => true, mcpServer: () => false, allSkills: true }
          : undefined);
        capabilityRoutingConfig = {
          ...capabilityRoutingConfig,
          ...reviewCapabilityConfig,
        };
        assertCurrentHost('local capability isolation');
      } catch (error) {
        releaseHostBindingLeaseIfNeeded();
        if (error instanceof CodexRouteSelectionChangedError) throw error;
        throw new Error(
          `Cannot prepare this Codex session's capability scope: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (hosted && hostedGuest) {
      // 受邀者(另一个账号)：本机用户的全局说明、Skill、插件与 MCP 不进入会话。受邀者带来的
      // Skill(会话目录内)、Codex 自带 Skill 与经隧道的 MCP 保留，与同账号托管会话一致。
      try {
        assertCurrentHost('Shared-user capability isolation');
        // 受邀者目录里没有本机用户的全局说明；没有受邀者目录(旧接线)时仍按 fail-closed 检查。
        await assertNoCodexUserInstructions(sessionCodexHome);
        const guestCapabilityConfig = await this.buildLocalCapabilityIsolationConfig(host, opts.workingDir, {
          skill: (skillPath, scope) => guestSkillAllowed!(skillPath, scope),
          mcpServer: (serverName) => hosted.mcpServers.includes(serverName),
        });
        capabilityRoutingConfig = mergeCodexSkillConfigOverrides(capabilityRoutingConfig, guestCapabilityConfig);
        assertCurrentHost('Shared-user capability isolation');
      } catch (error) {
        releaseHostBindingLeaseIfNeeded();
        if (error instanceof CodexRouteSelectionChangedError) throw error;
        // 已带错误码的(如 [REMOTE_AGENT_UNSUPPORTED])原样交给受邀者界面。
        if (error instanceof Error && /^\[[A-Z][A-Z0-9_]+\]/.test(error.message)) throw error;
        throw new Error(
          `Cannot start Codex for a shared user safely: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // 设备托管：本机 MCP 一律停用，只用任务所在电脑经隧道提供的 Cindy 工具(令牌放在隧道路径里，
    // 本机 MCP 的 bearer 令牌对隧道无效)。
    let hostedLocalMcpNames: string[] = [];
    // 受邀者：白名单之外的 Codex 功能在线程配置里逐个关闭(启动时按 app-server 的功能清单生成)。
    let hostedGuestFeatureConfig: Record<string, false> = {};
    const readHostedMcpConfig = (): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const name of hostedLocalMcpNames) {
        if (!hosted!.mcpServers.includes(name)) out[`mcp_servers.${name}.enabled`] = false;
      }
      const base = `${stripTrailingSlashes(hosted!.tunnelUrl)}/t/${encodeURIComponent(hosted!.tunnelToken)}/mcp/`;
      for (const name of hosted!.mcpServers) {
        out[`mcp_servers.${name}.url`] = `${base}${encodeURIComponent(name)}`;
        out[`mcp_servers.${name}.enabled`] = true;
      }
      return out;
    };
    const readSessionMcpConfig = (): Record<string, unknown> => {
      const client = opts[LOCAL_AGENT_CLIENT];
      if (client) return {
        [`mcp_servers.${client.mcpName ?? 'client'}.url`]: client.url,
        [`mcp_servers.${client.mcpName ?? 'client'}.http_headers`]: { Authorization: `Bearer ${client.token}` },
        [`mcp_servers.${client.mcpName ?? 'client'}.enabled`]: true,
        [`mcp_servers.${client.mcpName ?? 'client'}.default_tools_approval_mode`]: 'approve',
      };
      if (hosted) return readHostedMcpConfig();
      const config = host.getSessionMcpConfig(opts.sessionInstanceId, {
        vendorOptions: vo,
        workingDir: opts.workingDir,
      });
      if (opts.remoteHostId && opts.botRuntimeProfile?.mcpPolicy
        && typeof config['mcp_servers.cindy_helper.url'] !== 'string') {
        throw new Error('Remote Codex Bot tools are not ready. Retry after the active remote task finishes.');
      }
      return config;
    };
    let botMcpConfig: Record<string, unknown> = opts[LOCAL_AGENT_CLIENT] ? { 'features.apps': false } : {};
    if (opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly) {
      botMcpConfig.model_catalog_json = localToolCatalog;
      const features = await listCodexFeatures(cursor => host.request(Method.ExperimentalFeatureList, { cursor, limit: 100 }));
      const infrastructure = new Set(['secret_auth_storage', 'enable_request_compression', 'system_proxy_fallback', 'content_item_kinds', 'compaction_image_budget']);
      for (const feature of features) {
        if (infrastructure.has(feature.name) || feature.stage === 'removed' || feature.stage === 'deprecated' && !feature.enabled) continue;
        botMcpConfig[`features.${feature.name}`] = false;
      }
      Object.assign(botMcpConfig, { web_search: 'disabled', include_apply_patch_tool: false, project_doc_max_bytes: 0,
        'features.shell_tool': false, 'features.unified_exec': false, 'features.shell_snapshot': false,
        'features.view_image': false, 'features.code_mode': false, 'features.code_mode_only': false,
        'features.js_repl': false, 'features.browser_use': false, 'features.computer_use': false,
        'features.image_generation': false, 'features.multi_agent': false, 'features.multi_agent_v2': false,
        'memories.generate_memories': false, 'memories.use_memories': false });
    }
    if (!reviewMode && isolatedBotProfile(opts.botRuntimeProfile)?.mcpPolicy) {
      try {
        const response = await host.request<{ config?: Record<string, unknown> }>(
          Method.ConfigRead, { includeLayers: false },
          { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
        );
        assertCurrentHost('Bot MCP configuration');
        const transports = new Set(Object.entries(asRecord(asRecord(response.config).mcp_servers))
          .filter(([, value]) => hasCodexMcpTransport(value)).map(([name]) => name));
        for (const [key, value] of Object.entries(readSessionMcpConfig())) {
          const match = /^mcp_servers\.([A-Za-z0-9_-]+)\.(?:url|command)$/.exec(key);
          if (match && typeof value === 'string' && value.trim()) transports.add(match[1]);
        }
        botMcpConfig = buildCodexBotMcpConfigOverrides(isolatedBotProfile(opts.botRuntimeProfile)!.mcpPolicy, transports);
        // Remote daemons keep this shared transport disabled for ordinary tasks.
        if (opts.remoteHostId && transports.has('cindy_helper')) {
          botMcpConfig['mcp_servers.cindy_helper.enabled'] = true;
        }
        if (!makerMemoryEnabled && transports.has('cindy_memory')) {
          botMcpConfig['mcp_servers.cindy_memory.enabled'] = false;
        }
      } catch (error) {
        releaseHostBindingLeaseIfNeeded();
        if (error instanceof CodexRouteSelectionChangedError) throw error;
        throw new Error(`Cannot prepare Codex Bot MCP configuration: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    capabilityRoutingConfig = mergeCodexSkillConfigOverrides(
      capabilityRoutingConfig,
      refreshedBotSkillConfig ?? buildCodexBotSkillConfigOverrides(
        reviewMode ? undefined : botRuntimeSkillPolicy(opts.botRuntimeProfile),
      ),
    );
    // Host Skills of this session (e.g. 群协作 for a group's Cindy task) as explicit per-thread paths,
    // like a Bot's own Skills: Codex has no plugin-root mount. Local, non-Review threads only.
    const hostSkillPaths = reviewMode || hostedGuest || opts.remoteHostId ? [] : (opts.hostSkills ?? []).map((skill) => skill.filePath);
    if (hostSkillPaths.length) capabilityRoutingConfig = mergeCodexSkillConfigOverrides(capabilityRoutingConfig,
      { 'skills.config': hostSkillPaths.map((skillPath) => ({ path: skillPath, enabled: true })) });
    // 受邀者(另一个账号)不读本机用户的技能停用偏好(本机技能在上面已整体关闭)。
    const disabledSkillPaths = opts.remoteHostId || isolatedBotProfile(opts.botRuntimeProfile) || reviewMode || hostedGuest
      ? [] : [...(await this.deps.getDisabledSkillPaths?.() ?? [])];
    assertCurrentHost('Local Skill configuration');
    // 任务所在电脑提供了托管技能(已作为项目技能放在影子目录)：共用 CODEX_HOME 里本机的那份对这个线程停用。
    if (hosted?.controllerManagedSkills && !hostedGuest && !reviewMode) {
      for (const skill of await this.deps.getManagedSkills?.() ?? []) if (skill.path) disabledSkillPaths.push(skill.path);
      assertCurrentHost('Local Skill configuration');
    }
    const disabledSkillLaunch = snapshotDisabledSkillLaunch(disabledSkillPaths);
    const disabledSkillSnapshot = disabledSkillLaunch.identities;
    if (disabledSkillPaths.length > 0) {
      try {
        const response = await host.request<{ config?: Record<string, unknown> }>(
          Method.ConfigRead, { cwd: opts.workingDir, includeLayers: false },
          { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
        );
        assertCurrentHost('Local Skill configuration');
        const nativeSkills = asRecord(response.config?.skills).config;
        capabilityRoutingConfig = mergeCodexSkillConfigOverrides(
          mergeCodexSkillConfigOverrides(
            Array.isArray(nativeSkills) ? { 'skills.config': nativeSkills } : {},
            capabilityRoutingConfig,
          ),
          { 'skills.config': currentDisabledSkillLaunchPaths(disabledSkillLaunch).map((source) => ({ path: skillEntryPath(source), enabled: false })) },
        );
      } catch (error) {
        releaseHostBindingLeaseIfNeeded();
        if (error instanceof CodexRouteSelectionChangedError) throw error;
        throw new Error(`Cannot prepare local Skill configuration: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    capabilityRoutingConfig = {
      ...capabilityRoutingConfig,
      ...botMcpConfig,
      // Bot sessions must not absorb project AGENTS.md from the cwd chain —
      // their context is the Bot profile, not the workspace. A V2 teammate is
      // an ordinary project task and loads them like one.
      ...(!reviewMode && isolatedBotProfile(opts.botRuntimeProfile) ? { project_doc_max_bytes: 0 } : {}),
    };
    if (
      Object.keys(capabilityRoutingConfig).length > 0 &&
      !capabilityRoutingProtocolSupported
    ) {
      releaseHostBindingLeaseIfNeeded();
      throw new Error(
        `Cindy capability routing requires Codex app-server 0.145.0 or newer (current: ${initResp.userAgent ?? 'unknown'})`,
      );
    }
    // Only the official OpenAI OAuth route uses Codex Guardian. Third-party,
    // gateway and custom-provider routes use the current session model through
    // Cindy's host reviewer; they must never borrow the hidden Guardian model.
    let nativeAutoReviewUnavailable = false;
    let nativeApprovalsReviewerRouteSupported = sessionCredentialMode === 'oauth-bearer';
    let approvalsReviewerRouteSupported = nativeApprovalsReviewerRouteSupported;
    let nativeContinuationConfig: Record<string, unknown> = {};
    if (!reviewMode && nativeApprovalsReviewerRouteSupported) {
      try {
        const response = await host.request<{ config?: Record<string, unknown> }>(
          Method.ConfigRead, { cwd: opts.workingDir, includeLayers: false },
          { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
        );
        assertCurrentHost('Native auto-review policy');
        if (response.config) nativeContinuationConfig = nativeAutoReviewContinuationConfig(initResp.userAgent, response.config);
      } catch {
        // Failure to inspect policy must preserve native behavior, not replace an
        // unseen custom policy or disable review. No user config file is written.
        log.warn('Native auto-review continuation policy unavailable; preserving native policy');
      }
    }
    // Cindy's local app-server gets RUST_LOG only to emit the response timing trace
    // (env-builder). Codex hands its own environment to the commands it runs, so give
    // them the user's own value back, or keep the variable out when there was none.
    let commandRustLogConfig: Record<string, unknown> = {};
    if (!opts.remoteHostId) {
      const userRustLog = process.env.RUST_LOG;
      if (userRustLog?.trim()) {
        commandRustLogConfig = { 'shell_environment_policy.set.RUST_LOG': userRustLog };
      } else {
        try {
          const response = await host.request<{ config?: Record<string, unknown> }>(
            Method.ConfigRead, { cwd: opts.workingDir, includeLayers: false },
            { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
          );
          assertCurrentHost('Command environment policy');
          commandRustLogConfig = codexCommandRustLogExclusion(response.config?.shell_environment_policy) ?? {};
        } catch (error) {
          if (error instanceof CodexRouteSelectionChangedError) throw error;
          // Replacing an exclusion list that could not be read might expose a variable the
          // user keeps from commands; a stray log filter is the lesser harm.
          log.warn('Codex command environment policy unavailable; RUST_LOG may reach commands');
        }
      }
    }
    const readonlyReferenceDirsSupported = supportsCodexReadonlyReferenceDirs(initResp.userAgent);
    const resumeExcludeTurnsSupported = supportsCodexResumeExcludeTurns(initResp.userAgent);
    // Verified with 0.156.0: features.view_image removes the native reader.
    // 0.145.0 ignores this flag and reads images outside the permission scope.
    if (hardReadOnly && process.platform === 'win32' && !codexUserAgentAtLeast(initResp.userAgent, [0, 156, 0])) {
      releaseHostBindingLeaseIfNeeded();
      throw new Error(
        `Windows Cindy Review requires Codex app-server 0.156.0 or newer to enforce scoped reads (current: ${initResp.userAgent ?? 'unknown'})`,
      );
    }
    if (hardReadOnly && !readonlyReferenceDirsSupported) {
      releaseHostBindingLeaseIfNeeded();
      throw new Error(
        `Cindy Review requires Codex permission profiles from app-server 0.144.6 or newer (current: ${initResp.userAgent ?? 'unknown'})`,
      );
    }
    if (mutableExtraDirs.length > 0 && !readonlyReferenceDirsSupported) {
      releaseHostBindingLeaseIfNeeded();
      throw new Error(
        `Codex reference directories require app-server 0.144.6 or newer (current: ${initResp.userAgent ?? 'unknown'})`,
      );
    }
    if (
      mutablePermissionMode === 'auto' &&
      !(approvalsReviewerProtocolSupported && approvalsReviewerRouteSupported)
    ) {
      log.warn('Codex Auto falling back to user approvals: automatic reviewer is unavailable on this route', {
        userAgent: initResp.userAgent,
        providerId: opts.providerId ?? null,
        credentialMode: sessionCredentialMode ?? 'unknown',
        remote: Boolean(opts.remoteHostId),
        protocolSupported: approvalsReviewerProtocolSupported,
        routeSupported: approvalsReviewerRouteSupported,
      });
    }
    // 闭包 capture 一次, 整个 session 复用 — codexHome 是 server 进程级常量, host 不变就不变。
    // memories 目录是 codex 自家私域 (<CODEX_HOME>/memories/), 永远塞进 writableRoots,
    // 即使用户当前没开 memories: 写权限多给一个固定子目录开销可忽略, 还能避免"开关 memories
    // 后第一个 turn 之内写入失败"的 race。
    // 关键: codexHome 可能是 remote Linux 路径(/root/.xdt-server/...) — 此时必须
    // 用 posix join, 否则 Windows 上 path.join 会拼出反斜杠分隔符, daemon 反序列化
    // writable_roots (AbsolutePathBuf) 时 Path::is_absolute() = false → 报
    // "AbsolutePathBuf deserialized without a base path" -32600。
    // 判断: 以 '/' 开头视为 posix, 其它走平台默认 (Windows 本地 codex daemon)。
    const joinCodexHome = (sub: string) =>
      sessionCodexHome?.startsWith('/')
        ? `${sessionCodexHome.replace(/\/+$/, '')}/${sub}`
        : path.join(sessionCodexHome ?? '', sub);
    // 受邀者会话关闭 Codex 记忆，也不把本机的 CODEX_HOME 路径交给任务所在电脑的沙箱。
    const codexExtraWritableRoots = hardReadOnly || !sessionCodexHome || hostedGuest
      ? []
      : [joinCodexHome('memories')];
    // 设备托管：工作区在任务所在电脑上，根目录用那台电脑的真实路径(随 exec-server 环境下发)。
    const runtimeWorkspaceRoots = (): string[] =>
      hardReadOnly
        ? [opts.workingDir]
        : [...new Set([hosted?.workingDir ?? opts.workingDir, ...mutableExtraDirs, ...mutableWritableDirs])];
    const runtimeWritableRoots = (): string[] =>
      hardReadOnly ? [] : [...new Set([hosted?.workingDir ?? opts.workingDir, ...mutableWritableDirs])];
    // Auto-review 传给 core 的会话平台(决定是否抹平 macOS /private firmlink)。远端会话的 host
    // process.platform 不代表远端 OS(host 可能 macOS、远端 Linux)——远端 OS 未接入前保守传 'linux'
    // 关掉抹平 → fail-closed(不把远端 /private/tmp 误当 /tmp 区内)。本地用真实 process.platform。
    // 定义在此(startSession 作用域,opts=session)以避开 awaitApprovalDecision 内层 opts 的遮蔽。
    const sessionReviewPlatform: NodeJS.Platform = opts.remoteHostId ? 'linux' : hosted ? hosted.platform : process.platform;
    const reviewAutoAction = (action: ReviewableAction, hostAutoApprove = false, hostShortcutOnly = false, subagentCall = false): Promise<AutoReviewDecision> => {
      const directoryGeneration = autoReviewDirectoryGeneration;
      const request = {
        sessionId: opts.sessionId,
        agentKind: 'codex' as const,
        providerId: mutableProviderId,
        // app-server may normalize the wire model id to an alias that does not
        // exist in Cindy's catalog. Review through the user's selected catalog
        // model so the exact current provider route remains resolvable.
        model: mutableCatalogModel ?? mutableModel,
        userIntent: currentAutoReviewIntent,
        precedingBlockedActions: autoReviewActionContext.precedingBlockedActions,
        ...((agentContext) => agentContext ? { agentContext } : {})(autoReviewAgentText.snapshot(undefined, !subagentCall)),
        ...(currentAutoReviewAuthority ? { authorizationContext: currentAutoReviewAuthority } : {}),
        action,
        workspaceRoots: runtimeWorkspaceRoots().filter(
          (dir): dir is string => typeof dir === 'string' && dir.length > 0,
        ),
        writableRoots: runtimeWritableRoots().filter(
          (dir): dir is string => typeof dir === 'string' && dir.length > 0,
        ),
        platform: sessionReviewPlatform,
      };
      let key: string | undefined;
      let pending: Promise<AutoReviewDecision> | undefined;
      return withAutoReviewContext(request, this.deps.reviewAutoPermissionAction, (prepared) => {
        // 这三处是 Cindy 自己的确定性文案(不含用户数据),标 policyReason 才能进诊断/UI 通道;
        // 缺标会被当成模型自由文本过滤掉,通知只剩一句通用文案。
        if (request.userIntent !== currentAutoReviewIntent || request.authorizationContext !== (currentAutoReviewAuthority ?? undefined)) {
          return Promise.resolve({
            verdict: 'block',
            reason: 'User instructions changed; retry against the current request.',
            policyReason: true,
          });
        }
        key = JSON.stringify([prepared, hostAutoApprove, hostShortcutOnly]);
        const cached = autoReviewDecisionCache.get(key);
        pending = cached ?? resolveAutoReviewDecision(
            prepared,
            this.deps.reviewAutoPermissionAction,
            hostAutoApprove,
            hostShortcutOnly,
          );
        if (!cached) autoReviewDecisionCache.set(key, pending);
        return pending;
      }, (decision) => {
        if (!pending || !key) return decision;
        if (request.userIntent !== currentAutoReviewIntent || request.authorizationContext !== (currentAutoReviewAuthority ?? undefined)
            || autoReviewDecisionCache.get(key) !== pending) {
          return {
            verdict: 'block',
            reason: 'User instructions changed; retry against the latest authorization.',
            policyReason: true,
          };
        }
        if (directoryGeneration !== autoReviewDirectoryGeneration) {
          return {
            verdict: 'block',
            reason: 'Directory permissions changed; retry with the current scope.',
            policyReason: true,
          };
        }
        autoReviewActionContext.record(action, decision);
        return decision;
      });
    };
    const readonlyReferencesConfig = (): Record<string, unknown> => ({
      [`permissions.${READONLY_REFERENCES_PERMISSION_PROFILE}`]: {
        filesystem: {
          ':root': 'read',
          ':workspace_roots': 'read',
          ':tmpdir': 'write',
          ':slash_tmp': 'write',
          [opts.workingDir]: {
            '.': 'write',
            '.git': 'read',
            '.agents': 'read',
            '.codex': 'read',
          },
          ...Object.fromEntries(mutableWritableDirs.map((dir) => [dir, 'write'])),
          ...(codexExtraWritableRoots[0] ? { [codexExtraWritableRoots[0]]: 'write' } : {}),
        },
        network: { enabled: false },
      },
    });
    const reviewPermissionsConfig: Record<string, unknown> = {
      [`permissions.${REVIEW_PERMISSION_PROFILE}`]: {
        filesystem: {
          ':root': 'deny',
          ':minimal': 'read',
          ':tmpdir': 'deny',
          ':slash_tmp': 'deny',
          ':workspace_roots': {
            '.': 'read',
            ...REVIEW_CREDENTIAL_GLOB_DENIES,
          },
          ...Object.fromEntries(
            reviewReadPaths.map((candidate) => [
              candidate,
              reviewReadDirectories.has(candidate)
                ? { '.': 'read', ...REVIEW_CREDENTIAL_GLOB_DENIES }
                : 'read',
            ]),
          ),
        },
        network: { enabled: false },
      },
    };
    // Codex same-turn 插话走 `turn/steer` 方法，不走
    // `experimentalFeature/enablement/set`。这里特意不 push `{ steer: true }`:
    // 2026-06 实测当前内置 app-server 的 enablement 白名单没有 `steer`，
    // 强行写入会让整次 enablement/set 失败，并连带破坏 memory override 热更新。
    // memory 覆盖只在 host 起来后能 push (RPC); 第一次 startSession 触发, 后续 setMemory 自己 push。
    // 普通会话失败仍降级继续；Review 的“无记忆”是安全边界，关闭失败必须拒绝启动。
    assertCurrentHost('memory override');
    if (!opts.remoteHostId) {
      try {
        await this.ensureMemoryOverridePushed(
          host,
          currentHostKey,
          reviewMode ? false : undefined,
        );
      } catch (e) {
        if (reviewMode) {
          releaseHostBindingLeaseIfNeeded();
          await this.retireHostKey(
            currentHostKey,
            'Cindy Review could not disable Codex memory',
            {
              failIfActive: false,
              logPrefix: 'codex review memory isolation',
              ...(capturedHostWasRegistered ? { expectedHost: host } : {}),
              expectedGeneration: hostGeneration,
            },
          ).catch((retireError) => {
            log.warn('failed to retire Review host after memory isolation failure', {
              error: retireError instanceof Error ? retireError.message : String(retireError),
            });
          });
          throw new Error('Cindy Review could not disable Codex memory; review was not started');
        }
        log.warn('ensureMemoryOverridePushed failed, continuing without memory override', {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    const textOnlyPolicyCleanups = new Map<string, () => void>();
    const registerCodexMcpContext = (
      threadId: string,
      mcpCallerKind: 'root' | 'descendant',
    ): void => {
      // remoteHostId 不再跳过:远端 daemon 经 SSH remote-forward 直连本机
      // HTTP MCP bridge 后,tool call 同样按 params._meta.threadId 路由,
      // 需要这条注册让 CodexMcpThreadContextStore 能解析 remote thread。
      if (!textOnlyPolicyCleanups.has(threadId) && !opts.remoteHostId && host.isCodexProxyActive()
        && this.deps.registerCodexTextOnlyPolicy) {
        textOnlyPolicyCleanups.set(threadId, this.deps.registerCodexTextOnlyPolicy(threadId, () => activeToolsDisabled));
      }
      if (!sid || reviewMode) return;
      try {
        const register = this.deps.registerCodexMcpThreadContext;
        if (!register) return;
        register({
          threadId,
          sessionId: sid,
          mcpCallerKind,
          mcpCallerAttested: true,
          ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
          workingDir: opts.workingDir,
          ...((makerMemoryEnabled || opts.makerMemoryScopeKey) ? { memoryScopeKey } : {}),
          // remote thread ctx: scope key 语义见 buildMemoryScopeKey。
          ...(opts.remoteHostId ? { remoteHostId: opts.remoteHostId } : {}),
          vendorOptions: vo,
        });
        log.debug('codex MCP thread context registered', {
          threadId: prefixId(threadId),
          sessionId: prefixId(sid),
          mcpCallerKind,
          orcaRole: typeof vo.orcaRole === 'string' ? vo.orcaRole : undefined,
          workerId: typeof vo.orcaWorkerId === 'string' ? prefixId(vo.orcaWorkerId) : undefined,
        });
      } catch (e) {
        log.warn('registerCodexMcpThreadContext threw', { error: String(e) });
      }
    };
    let registeredRootCodexThreadId: string | undefined;
    let mcpInstanceClosed = false;
    const closeCodexMcpInstance = (): void => {
      if (mcpInstanceClosed) return;
      mcpInstanceClosed = true;
      if (!opts.sessionInstanceId) return;
      try { this.deps.closeCodexMcpSessionInstance?.(opts.sessionInstanceId); }
      catch (error) { log.warn('closeCodexMcpSessionInstance threw', { error: String(error) }); }
    };
    const unregisterCodexMcpContext = (threadId: string): void => {
      if (registeredRootCodexThreadId === threadId) registeredRootCodexThreadId = undefined;
      textOnlyPolicyCleanups.get(threadId)?.();
      textOnlyPolicyCleanups.delete(threadId);
      // 与 register 对齐:remote thread 同样注册过 context,close 时同样注销。
      if (!sid) return;
      try {
        const unregister = this.deps.unregisterCodexMcpThreadContext;
        if (!unregister) return;
        if (opts.sessionInstanceId) unregister(threadId, opts.sessionInstanceId);
        else unregister(threadId);
        log.debug('codex MCP thread context unregistered', {
          threadId: prefixId(threadId),
        });
      } catch (e) {
        log.warn('unregisterCodexMcpThreadContext threw', { error: String(e) });
      }
    };
    const descendantMcpThreadIds = new Set<string>();
    const registerRootCodexMcpContext = (): void => {
      descendantMcpThreadIds.delete(threadId);
      registerCodexMcpContext(threadId, 'root');
      registeredRootCodexThreadId = threadId;
    };
    const registerDescendantCodexMcpContext = (descendantThreadId: string): void => {
      if (descendantThreadId === threadId || descendantMcpThreadIds.has(descendantThreadId)) return;
      descendantMcpThreadIds.add(descendantThreadId);
      registerCodexMcpContext(descendantThreadId, 'descendant');
      // Native descendants inherit the root tier. V2 rejects direct child
      // settings updates; the trusted request exit also clamps stale tiers.
    };
    const unregisterDescendantCodexMcpContexts = (): void => {
      for (const descendantThreadId of descendantMcpThreadIds) {
        unregisterCodexMcpContext(descendantThreadId);
      }
      descendantMcpThreadIds.clear();
    };

    // ── 子代理卡实时状态(V1 / V2 双轨) ──────────────────────────────────────
    // 子代理跑在自己的 thread 里,app-server 把子线程的 item / tokenUsage / turn 通知
    // 一并推给本连接;host 按 lineage 归到 root 后经 descendantNotification 投到这里
    // (刻意不进主线程 dispatch,否则子代理的 exec 会被渲染成主会话自己的工具调用)。
    // 聚合逻辑在 subagent-live-cards.ts(纯函数、可单测),这里只负责把快照按 spawn 卡
    // 的同一 taskId 发成 agent_task_update —— 卡片本体与 Claude 子代理共用
    // AgentTaskCard,本改动只补 Codex 侧缺失的数据源,不新建 UI。
    /**
     * 正在发子代理卡帧 —— eventQueue.push 的探针据此跳过主 turn 存活判定。
     * 只在同步的 emitSubagentCardUpdate 内为 true(见那里的注释)。
     */
    let emittingDescendantUpdate = false;
    const configuredSubagentRoute = host.getSubagentRoute?.();
    const configuredSubagentModelFallback = configuredSubagentRoute?.catalogModel
      ?? host.getSubagentModelFallback?.();
    const subagentLiveCards = createSubagentLiveCardTracker({
      // Fake/legacy hosts used by older callers may not expose this optional
      // Cindy metadata accessor; absence must remain an honest no-model state.
      subagentModelFallback: configuredSubagentModelFallback,
      lockSubagentModel: Boolean(configuredSubagentRoute),
    });

    const emitSubagentCardUpdate = (
      update: SubagentLiveCardUpdate,
      lifecycle: Pick<AgentEvent, 'turnScope' | 'backgroundTurnStartedAt'> = {},
    ): void => {
      // 子代理帧**不得**参与主 turn 的存活判定。eventQueue.push 上装了探针:产品进展事件会刷新
      // upstreamIdleLastEventAt + armUpstreamIdle(),并喂给 observeReconnectStallEvent ——
      // 而 `agent_task_update` 正在 isReconnectRecoveryEvent 的白名单里(那对 Claude 的主线程
      // Task 更新是对的,不能从白名单里删)。于是子线程一有进展就会重置主线程的静默计时、
      // 清掉 reconnect deadline:主 turn 其实已经哑火,却因为子代理还在跑而永远检测不出来
      // (review)。子线程有进展 ≠ 主 turn 已恢复。
      //
      // push 是同步的,所以这个标志在 set 与 clear 之间不会被别的事件穿插。
      emittingDescendantUpdate = true;
      try {
        eventQueue.push({
        type: 'agent_task_update',
        data: {
          provider: 'codex',
          taskId: update.taskId,
          parentToolUseId: update.taskId,
          status: update.status,
          subagentObservation: {
            kind: update.status === 'running' ? 'progress' : 'terminal',
            logicalSubagentId: update.taskId,
            parentToolUseId: update.taskId,
          },
          ...(update.subagentTranscript ? {
            subagentTranscript: update.subagentTranscript,
            subagentTranscriptChildren: [...new Set(update.subagentTranscript.map(entry => entry.childId))],
          } : {}),
          ...(update.agentPath ? { title: update.agentPath } : {}),
          ...(update.model !== undefined ? { model: update.model } : {}),
          ...(update.lastToolName ? { lastToolName: update.lastToolName } : {}),
          ...(update.lastToolSummary ? { lastToolSummary: update.lastToolSummary } : {}),
          ...(update.recentActivities ? { recentActivities: update.recentActivities } : {}),
          usage: {
            ...(update.totalTokens > 0 ? { totalTokens: update.totalTokens } : {}),
            ...(update.toolUses > 0 ? { toolUses: update.toolUses } : {}),
            durationMs: update.durationMs,
          },
          },
          source: 'codex',
          ...lifecycle,
        });
      } finally {
        emittingDescendantUpdate = false;
      }
    };

    /**
     * 把一个子线程接进本会话的后代路由:host 血缘(通知与 approval 归 root)+
     * MCP context + 宿主的 child-thread 登记。
     *
     * codex 0.145 对 spawn 出的子线程**从不发** `thread/started`(它只在显式
     * thread/start / fork RPC 时发),所以血缘的唯一可靠来源是 spawn item 自带的
     * agentThreadId / receiverThreadIds —— 识别 spawn 的那一刻就得登记,不能等一条
     * 永远不会来的通知。等待的后果(2026-08-04 生产实测):子线程全部通知在 host 的
     * 5s TTL 缓冲里静默过期,子代理卡没有任何实时数据、终态永远不到,永久转圈。
     * 各步幂等:更新版 codex 若补发 thread/started,重复建边是 no-op,但 host 仍会
     * 转发该通知——它携带的 thread.model 是实际模型的唯一观测入口(codex review)。
     */
    const registerDescendantThreadRouting = (
      childThreadId: string,
      parentThreadId: string,
      rootTurnId?: string,
    ): void => {
      if (!childThreadId || childThreadId === parentThreadId) return;
      descendantParentThreadByThreadId.set(childThreadId, parentThreadId);
      const inheritedRootTurnId = rootTurnId
        ?? rootTurnIdByDescendantThreadId.get(parentThreadId);
      if (inheritedRootTurnId) {
        rootTurnIdByDescendantThreadId.set(childThreadId, inheritedRootTurnId);
        // A grandchild lineage may have arrived before the root spawn item.
        // Backfill the whole known subtree before host registration replays its
        // buffered notifications synchronously.
        propagateRootTurnToDescendants(childThreadId, inheritedRootTurnId);
      }
      // 测试用的 fake host 可能没有这个方法;真实 AppServerHost 恒有。
      host.registerDescendantLineage?.(childThreadId, parentThreadId);
      const inheritedSelection = capabilitySelectionTextByThreadId.get(parentThreadId)
        ?? (parentThreadId === threadId && currentTurnId
          ? capabilitySelectionTextByTurnId.get(currentTurnId)
          : undefined);
      if (
        inheritedSelection !== undefined
        && !capabilitySelectionTextByThreadId.has(childThreadId)
      ) {
        capabilitySelectionTextByThreadId.set(childThreadId, inheritedSelection);
        propagateCapabilitySelectionToDescendants(childThreadId);
      }
      registerDescendantCodexMcpContext(childThreadId);
      this.deps.registerCodexChildThreadForParent?.({ parentThreadId, childThreadId });
    };

    const reserveDescendantThreadRouting = (
      childThreadId: string,
      parentThreadId: string,
    ): void => {
      if (!childThreadId || childThreadId === parentThreadId) return;
      host.reserveDescendantLineage?.(childThreadId, parentThreadId);
    };

    /**
     * 只登记 spawn item 暴露的血缘,不建卡、不发帧。
     *
     * pre-turn / turn-start 对账会把 item handler 整体排队;若连血缘也等到重放才登记,
     * child 通知会在 AppServerHost 的 5s TTL 内过期。这里允许在归属尚未对账时先做
     * 幂等路由登记,卡片 tracker 与 translator 仍严格留在原队列顺序里处理。
     */
    const reserveSubagentSpawnLineage = (item: unknown): string[] => {
      const registration = readCodexSubagentSpawnRegistration(item);
      if (!registration) return [];
      for (const childThreadId of registration.childThreadIds) {
        reserveDescendantThreadRouting(childThreadId, threadId);
      }
      return registration.childThreadIds;
    };

    const registerSubagentSpawnLineage = (item: unknown, rootTurnId: string): boolean => {
      const registration = readCodexSubagentSpawnRegistration(item);
      if (!registration) return false;
      for (const childThreadId of registration.childThreadIds) {
        registerDescendantThreadRouting(childThreadId, threadId, rootTurnId);
      }
      return true;
    };

    const pendingSpawnLineageByTurn = new Map<string, Set<string>>();
    const rememberPendingSpawnLineage = (turnId: string | null | undefined, childThreadIds: string[]): void => {
      if (!turnId || childThreadIds.length === 0) return;
      const pending = pendingSpawnLineageByTurn.get(turnId) ?? new Set<string>();
      for (const childThreadId of childThreadIds) pending.add(childThreadId);
      pendingSpawnLineageByTurn.set(turnId, pending);
    };
    const discardPendingSpawnLineage = (turnId: string | null | undefined): void => {
      if (!turnId) return;
      const pending = pendingSpawnLineageByTurn.get(turnId);
      if (!pending) return;
      pendingSpawnLineageByTurn.delete(turnId);
      for (const childThreadId of pending) {
        host.discardPendingDescendantLineage?.(childThreadId, threadId);
      }
    };
    const discardPendingSpawnLineageIds = (childThreadIds: string[]): void => {
      for (const childThreadId of childThreadIds) {
        host.discardPendingDescendantLineage?.(childThreadId, threadId);
      }
    };

    const handleDescendantNotification = (
      childThreadId: string,
      method: string,
      params: unknown,
    ): void => {
      const record = params && typeof params === 'object'
        ? params as Record<string, unknown>
        : null;
      const turnId = typeof record?.turnId === 'string'
        ? record.turnId
        : record?.turn && typeof record.turn === 'object'
          && typeof (record.turn as Record<string, unknown>).id === 'string'
          ? (record.turn as Record<string, unknown>).id as string
          : undefined;
      const isItemNotification =
        method === 'item/started' || method === 'item/updated' || method === 'item/completed';
      const descendantTurnIsTerminal = turnId !== undefined
        && terminalDescendantTurnIds.has(turnId);

      if (method === 'turn/started') {
        bindCapabilitySelectionToDescendantTurn(childThreadId, turnId);
      } else if (isItemNotification && !descendantTurnIsTerminal) {
        bindCapabilitySelectionToDescendantTurn(childThreadId, turnId);
        if (method === 'item/completed') {
          completeActiveToolContext(record?.item, turnId);
        } else {
          noteActiveToolContext(record?.item, turnId);
        }
      }

      // 嵌套子代理:孙线程的 spawn item 只出现在**子线程自己**的事件流里,主线程的
      // itemStarted 永远看不到。0.145 又没有 thread/started 可等,这里就是孙线程
      // 唯一的入卡(和 approval 路由)入口。
      // turn/completed 可以先于后台收尾的 item/completed。迟到 item 不得重建工具
      // provenance,但 completed spawn 仍是 0.145 的权威血缘来源,不能一起被终态闩挡掉。
      if (isItemNotification && (!descendantTurnIsTerminal || method === 'item/completed')) {
        const nested = readCodexSubagentSpawnRegistration(
          record?.item,
        );
        if (nested) {
          for (const grandChildThreadId of nested.childThreadIds) {
            registerDescendantThreadRouting(grandChildThreadId, childThreadId);
            const replayedNested = subagentLiveCards.noteDescendantThread(
              grandChildThreadId,
              childThreadId,
              nested.model,
              nested.failed === true,
              true,
            );
            if (replayedNested) {
              emitSubagentCardUpdate(
                replayedNested,
                descendantUpdateLifecycle(grandChildThreadId),
              );
            }
          }
        }
      }
      if (method === 'turn/diff/updated') {
        const diffParams = params as { turnId?: unknown; diff?: unknown; cindyOmitted?: unknown } | null;
        if (
          currentTurnId
          && !descendantTurnIsTerminal
          && diffParams
          && typeof diffParams.turnId === 'string'
          && typeof diffParams.diff === 'string'
        ) {
          publishTurnDiff(
            childThreadId,
            currentTurnId,
            diffParams.cindyOmitted === 'oversized' ? null : diffParams.diff,
          );
        }
      }
      const update = subagentLiveCards.handleDescendantNotification(childThreadId, method, params);
      if (update) emitSubagentCardUpdate(update, descendantUpdateLifecycle(childThreadId));
      const observedIdentity = host.getObservedSubagentIdentity?.(childThreadId);
      const observedParentThreadId = descendantParentThreadByThreadId.get(childThreadId);
      if (observedIdentity && observedParentThreadId) {
        const identityUpdate = subagentLiveCards.noteDescendantThread(
          childThreadId,
          observedParentThreadId,
          observedIdentity.model,
        );
        if (identityUpdate) {
          emitSubagentCardUpdate(identityUpdate, descendantUpdateLifecycle(childThreadId));
        }
      }

      // Descendant thread token usage accounting: mirror the fork/resume baseline guard
      // from subagent-live-cards.ts so inherited parent history is never double-billed,
      // reconcile total-based deltas against dropped/reordered frames, update cumulative
      // request metering (without touching parent contextTokens), and emit an incremental
      // Codex usage receipt so subagent tokens reach the daily/session ledger.
      let descendantUsageState = descendantUsageStateByThread.get(childThreadId);
      if (!descendantUsageState || descendantUsageState.generation !== usageExecutionGeneration) {
        descendantUsageState = {
          generation: usageExecutionGeneration,
          observedLiveTurnIds: new Set<string>(),
        };
        descendantUsageStateByThread.set(childThreadId, descendantUsageState);
      }
      if ((method === 'turn/started' || isItemNotification) && turnId && descendantUsageState.cursor === undefined) {
        descendantUsageState.observedLiveTurnIds.add(turnId);
        if (descendantUsageState.observedLiveTurnIds.size > 32) {
          const oldest = descendantUsageState.observedLiveTurnIds.values().next().value;
          if (oldest !== undefined) descendantUsageState.observedLiveTurnIds.delete(oldest);
        }
      } else if (method === 'thread/tokenUsage/updated') {
        const usageParams = params as {
          turnId?: unknown;
          tokenUsage?: {
            total?: TokenUsageBreakdown;
            last?: TokenUsageBreakdown;
          };
        } | null;
        const cumulativeTotal = usageParams?.tokenUsage?.total;
        const last = usageParams?.tokenUsage?.last;
        const usageTurnId = typeof usageParams?.turnId === 'string' && usageParams.turnId
          ? usageParams.turnId
          : undefined;
        if (cumulativeTotal) {
          if (
            descendantUsageState.cursor === undefined &&
            usageTurnId &&
            !descendantUsageState.observedLiveTurnIds.has(usageTurnId)
          ) {
            // Fork/resume replay frame before the child's first live turn: anchor the
            // per-field baseline without billing inherited parent history again.
            descendantUsageState.cursor = cloneCodexUsageBreakdown(cumulativeTotal);
            descendantUsageState.observedLiveTurnIds.clear();
          } else {
            const reconciled = reconcileCodexUsageBreakdown(
              descendantUsageState.cursor,
              cumulativeTotal,
              last,
            );
            if (reconciled.nextCursor) {
              descendantUsageState.cursor = reconciled.nextCursor;
              descendantUsageState.observedLiveTurnIds.clear();
            }
            if (reconciled.segments.length > 0) {
              const rootTurnId = rootTurnIdByDescendantThreadId.get(childThreadId);
              const rootTurnOrigin = rootTurnId ? turnOriginByTurnId.get(rootTurnId) : undefined;
              const turnServiceTier = rootTurnOrigin?.serviceTier;
              const lastInputTotal = last?.inputTokens ?? 0;
              const lastCached = last?.cachedInputTokens ?? 0;
              const observed = opts.resolveUsagePriceVariant?.({
                threadId: childThreadId,
                inputTokens: lastInputTotal,
                outputTokens: last?.outputTokens ?? 0,
                cacheReadTokens: lastCached,
              });
              const trackedModel = subagentLiveCards.getThreadModel(childThreadId);
              const observedProxyModel = typeof observed === 'object' ? observed.model : undefined;
              const childModel =
                observedProxyModel ??
                observedIdentity?.model ??
                trackedModel?.model ??
                rootTurnOrigin?.model ??
                activeTurnModel ??
                mutableModel;
              const childModelConfirmed = Boolean(
                observedProxyModel?.trim() ||
                observedIdentity?.model?.trim() ||
                trackedModel?.confirmed,
              );
              const priceVariant =
                (typeof observed === 'object' ? observed.priceVariant : observed) ??
                ((turnServiceTier !== undefined ? turnServiceTier : serviceTierState.value) === 'ultrafast'
                  ? 'ultrafast'
                  : fastModeFromServiceTier(turnServiceTier !== undefined ? turnServiceTier : serviceTierState.value)
                    ? 'priority'
                    : 'standard');
              const childSegments: UsageSegment[] = reconciled.segments.map((seg) => ({
                id: nextCodexUsageReceiptId('codex-child'),
                ...seg,
                ...(childModel ? { model: childModel } : {}),
                modelConfirmed: childModelConfirmed,
                priceVariant,
              }));
              for (const seg of childSegments) {
                usageTracker.ingestRequestMeteringOnly(seg);
              }
              emitCodexUsageReceipt(childSegments, childModel, rootTurnId, true);
            }
          }
        }
      }

      if (method === 'turn/completed') {
        const status = record?.turn && typeof record.turn === 'object'
          ? (record.turn as Record<string, unknown>).status
          : undefined;
        if (turnId && status !== 'inProgress') {
          terminalDescendantTurnIds.add(turnId);
          capabilitySelectionTextByTurnId.delete(turnId);
          clearActiveToolContextsForTurn(turnId);
        }
      } else if (method === 'error' && turnId && record?.willRetry !== true) {
        terminalDescendantTurnIds.add(turnId);
        capabilitySelectionTextByTurnId.delete(turnId);
        clearActiveToolContextsForTurn(turnId);
      }
    };

    /**
     * 登记 spawn 映射,并回传"在 translator 之后重新声明真实聚合状态"的快照。
     *
     * 发帧点必须在 translateItemNotification **之后**,两个理由:
     *  - V2:translator 对 spawn 推一帧 status=running(无 usage),而重放出的状态可能
     *    已是终态 —— 先发会被那帧 running 盖回去(store 字段级 merge,usage 不丢但 status 丢);
     *  - V1:spawn 是 collabAgentToolCall,translator 在 completed phase 会无条件推一帧
     *    status=completed —— 那只是 spawn 工具调用自己收口,子线程可能还在跑。不重新声明
     *    就会把运行中的子代理提前标成完成,还会抹掉先到的 failed/stopped(review)。
     */
    const withFrozenSubagentSpawnIdentity = <T,>(item: T, _rootTurnId: string): T => {
      const registration = readCodexSubagentSpawnRegistration(item);
      if (!registration || !item || typeof item !== 'object' || Array.isArray(item)) return item;
      const observedIdentities = registration.childThreadIds
        .map((childThreadId) => host.getObservedSubagentIdentity?.(childThreadId))
        .filter((identity): identity is { model: string; reasoningEffort?: string } =>
          Boolean(identity?.model));
      const observedModels = new Set(observedIdentities.map((identity) => identity.model));
      const observedModel = observedIdentities.length === registration.childThreadIds.length
        && observedModels.size === 1
        ? observedIdentities[0]?.model
        : undefined;
      const model = observedModel
        ?? configuredSubagentRoute?.catalogModel
        ?? registration.model
        ?? configuredSubagentModelFallback;
      const current = item as Record<string, unknown>;
      const next: Record<string, unknown> = { ...current };
      if (model) next.model = model;
      const observedEfforts = new Set(
        observedIdentities
          .map((identity) => identity.reasoningEffort)
          .filter((effort): effort is string => Boolean(effort)),
      );
      const observedEffort = observedIdentities.length === registration.childThreadIds.length
        && observedEfforts.size === 1
        ? observedEfforts.values().next().value
        : undefined;
      if (observedEffort) {
        next.reasoningEffort = observedEffort;
      } else if (configuredSubagentRoute) {
        if (configuredSubagentRoute.reasoningEffort) {
          next.reasoningEffort = configuredSubagentRoute.reasoningEffort;
        } else {
          delete next.reasoningEffort;
        }
      }
      if (
        next.model === current.model
        && next.reasoningEffort === current.reasoningEffort
        && Object.hasOwn(next, 'reasoningEffort') === Object.hasOwn(current, 'reasoningEffort')
      ) return item;
      // 只改内部翻译视图：锁定路由展示 Proxy 的真实出站身份；未锁定时冻结 spawn
      // 当刻的显式/继承模型。上游 Codex item 与创建流程保持原样。
      return next as T;
    };

    const noteSubagentSpawnItem = (
      item: unknown,
      rootTurnId: string,
      phase: SubagentSpawnItemPhase,
    ): SubagentLiveCardUpdate | null => {
      if (!registerSubagentSpawnLineage(item, rootTurnId)) return null;
      // 先接 host 路由再进 tracker:registerDescendantLineage 会把子线程 TTL 缓冲里的
      // 早到通知同步补投进 handleDescendantNotification(tracker 缓冲),随后
      // noteSpawnItem 建卡时统一重放,首帧就带上真实用量。
      return subagentLiveCards.noteSpawnItem(item, undefined, phase);
    };
    const terminateHandleAfterThreadCleanupFailure = (reason: string): void => {
      if (closed) return;
      closed = true;
      cancelInteractionContinuation(reason);
      translatorRt.samplingSegments.clear();
      resetCodexGenerationTiming(translatorRt);
      resetUpstreamIdleForTurnEnd();
      unregisterCodexMcpContext(threadId);
      unregisterDescendantCodexMcpContexts();
      closeCodexMcpInstance();
      activeToolContexts.clear();
      approvalDenials.clear();
      completedActiveToolTurns.clear();
      capabilitySelectionTextByTurnId.clear();
      capabilitySelectionTextByThreadId.clear();
      descendantParentThreadByThreadId.clear();
      rootTurnIdByDescendantThreadId.clear();
      terminalDescendantTurnIds.clear();
      descendantUsageStateByThread.clear();
      // 与 close() 同规:handle 被终止后子代理卡不会再有消费者。同样先收终态再清 ——
      // 这条路径(thread cleanup failure / 强制 retire)恰恰是最容易留下永久转圈卡的。
      for (const update of subagentLiveCards.drainRunningForShutdown()) emitSubagentCardUpdate(update);
      subagentLiveCards.clear();
      abandonBufferedTurns(reason);
      abandonPendingCapabilitySteers();
      try { dismissAllPending(reason, 'deny'); } catch (e) { log.warn('dismissAllPending threw', { error: String(e) }); }
      try { dismissAllPendingUserInput(reason); } catch (e) { log.warn('dismissAllPendingUserInput threw', { error: String(e) }); }
      try { clearAllPendingUserInputInteractions(); } catch (e) { log.warn('clear pending user input threw', { error: String(e) }); }
      try { stopActiveRolloutPlanFallback(); } catch (e) { log.warn('stop rollout plan fallback threw', { error: String(e) }); }
      try { discardOverloadRetry(reason); } catch (e) { log.warn('cancel overload retry threw', { error: String(e) }); }
      subscription = null;
      flushUnsettledTurnUsageReceipt(currentTurnId ?? undefined);
      try { eventQueue.end(); } catch (e) { log.warn('eventQueue.end threw', { error: String(e) }); }
    };
    const retireCapturedHostAfterThreadCleanupFailure = async (
      reason: string,
    ): Promise<boolean> => {
      releaseHostBindingLeaseIfNeeded();
      if (!isCurrentHost()) {
        log.warn('thread cleanup failed after host replacement; skipping stale retire', {
          threadId,
          hostKey: currentHostKey,
          reason,
        });
        return false;
      }
      if (this.hostActiveUseCount(currentHostKey, host) > 0) return false;
      await this.retireHostKey(currentHostKey, reason, {
        failIfActive: true,
        logPrefix: 'codex thread cleanup',
        ...(capturedHostWasRegistered ? { expectedHost: host } : {}),
        expectedGeneration: hostGeneration,
        throwOnShutdownFailure: true,
      });
      await host.retire(reason, { throwOnTransportError: true });
      return true;
    };
    const runThreadCleanupOrRetire = async (params: {
      cleanupThreadId: string;
      reason: string;
      cleanup: () => Promise<void>;
      retireHostOnFailure?: boolean;
      closeHandleOnFailure?: boolean;
    }): Promise<boolean> => {
      try {
        await params.cleanup();
        return true;
      } catch (error) {
        log.warn('Codex thread cleanup failed', {
          threadId: params.cleanupThreadId,
          reason: params.reason,
          error: error instanceof Error ? error.message : String(error),
          retireHostOnFailure: params.retireHostOnFailure ?? true,
        });
        let exitConfirmed = false;
        if (params.retireHostOnFailure !== false) {
          try {
            exitConfirmed = await retireCapturedHostAfterThreadCleanupFailure(params.reason);
          } catch (retireError) {
            log.warn('Codex host retire after thread cleanup failure threw', {
              threadId: params.cleanupThreadId,
              reason: params.reason,
              error: retireError instanceof Error ? retireError.message : String(retireError),
            });
          }
        }
        if (params.closeHandleOnFailure !== false) terminateHandleAfterThreadCleanupFailure(params.reason);
        return params.closeHandleOnFailure === false && exitConfirmed;
      }
    };
    const releaseCurrentThreadSubscription = async (
      reason: string,
      opts: { retireHostOnFailure?: boolean; closeHandleOnFailure?: boolean } = {},
    ): Promise<boolean> => {
      const currentSubscription = subscription;
      if (!currentSubscription) return true;
      const released = await runThreadCleanupOrRetire({
        cleanupThreadId: threadId,
        reason,
        cleanup: () => currentSubscription.release(),
        retireHostOnFailure: opts.retireHostOnFailure ?? true,
        closeHandleOnFailure: opts.closeHandleOnFailure,
      });
      if (subscription === currentSubscription) subscription = null;
      if (!released && subscription === null) subscription = currentSubscription;
      return released;
    };
    const unsubscribeDetachedThread = async (
      detachedThreadId: string,
      reason: string,
      retireHostOnFailure = true,
    ): Promise<boolean> => runThreadCleanupOrRetire({
      cleanupThreadId: detachedThreadId,
      retireHostOnFailure,
      reason,
      cleanup: () => host.unsubscribeThread(detachedThreadId),
    });
    function currentApprovalConfig(): CodexPermissionConfig {
      if (opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly) return { approvalPolicy: 'never', sandbox: 'read-only' };
      if (hardReadOnly) {
        return { approvalPolicy: 'never', sandbox: 'read-only' };
      }
      const config = mapPermissionToCodex(
        mutablePermissionMode,
        approvalsReviewerProtocolSupported,
        approvalsReviewerRouteSupported,
      );
      return config;
    }

    function currentWorkspacePermissionProfile(): string | undefined {
      if (hardReadOnly) return REVIEW_PERMISSION_PROFILE;
      if (
        readonlyReferenceDirsSupported
        && (mutableExtraDirs.length > 0 || mutableWritableDirs.length > 0)
        && mutablePermissionMode !== 'bypassPermissions'
      ) {
        return READONLY_REFERENCES_PERMISSION_PROFILE;
      }
      return undefined;
    }

    function currentWorkspacePermissionProfileFingerprint(): string | null {
      const profile = currentWorkspacePermissionProfile();
      if (!profile) return null;
      return JSON.stringify({ profile, writableDirs: mutableWritableDirs });
    }

    const currentCompactionPct = () => this.deps.resolveModelCompactionPct?.(
      mutableProviderId, mutableCatalogModel ?? mutableModel,
    ) ?? null;
    const currentContextLimit = (): number | null => {
      // 任务级预算优先：本任务的工作窗口由用户显式选定，host 已收敛到目录上限内。
      if (mutableContextWindowBudget !== null) return mutableContextWindowBudget;
      const limit = this.deps.resolveModelContextLimit?.(mutableProviderId, mutableCatalogModel ?? mutableModel);
      return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : null;
    };
    // The user override takes precedence over the provider default. Keep the raw
    // setting for refresh detection (including reset). This requested window is
    // only a usage fallback until native reports its actual usable capacity.
    const effectiveThreadContextWindow = (contextLimit: number | null): number | null => {
      const customWindow = typeof initialCustomContextWindow === 'number'
        && Number.isFinite(initialCustomContextWindow) && initialCustomContextWindow >= 1
        ? Math.floor(initialCustomContextWindow)
        : null;
      return contextLimit ?? customWindow;
    };
    let appliedContextLimit = currentContextLimit();
    activeTurnContextLimit = effectiveThreadContextWindow(appliedContextLimit);
    activeTurnCompactionPct = currentCompactionPct() ?? 90;

    /** 设备托管：线程与每轮都选中任务所在电脑上的 exec-server 环境(工作目录与根都是那台电脑的路径)。 */
    function hostedEnvironmentParams(): { environments?: Array<Record<string, unknown>> } {
      if (!hosted || !hostedEnvironmentId) return {};
      return {
        environments: [{
          environmentId: hostedEnvironmentId,
          cwd: hosted.workingDir,
          runtimeWorkspaceRoots: runtimeWorkspaceRoots(),
        }],
      };
    }

    /** 设备托管：把任务所在电脑的 exec-server 登记成执行环境(同一个 id 再登记会换成新连接)。 */
    async function addHostedEnvironment(): Promise<void> {
      if (!hosted || !hostedEnvironmentId) return;
      assertCurrentHost('environment/add');
      await host.request(Method.EnvironmentAdd, {
        environmentId: hostedEnvironmentId,
        execServerUrl: `${stripTrailingSlashes(hosted.tunnelUrl.replace(/^http/, 'ws'))}/ws/exec-server`,
        authBearerToken: hosted.tunnelToken,
      }, { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS });
      assertCurrentHost('environment/add');
    }

    /**
     * 设备托管：执行环境首次握手失败(如 10 秒内没等到 initialize 回包)后，Codex 把这个环境记为失败，之后
     * 每一轮都跳过它——模型能回答，却没有 Shell 与文件工具，链路恢复也不会自己重连(固定 Codex 0.159.2：
     * 首次连接的结果只记一次)。下一轮开始前，隧道上已没有执行环境连接时问一次 Codex；环境已断开或已不在，
     * 就按同一个 id 重新登记，这一轮 turn/start 带上的环境选择会换成新连接。连接还开着时不发任何请求，
     * 正常发送路径不多一次往返。查询或重新登记失败只记日志，照常发送(不比原来更差)。
     */
    function repairHostedEnvironmentIfDisconnected(): Promise<void> | undefined {
      if (!hosted || !hostedEnvironmentId) return undefined;
      const openConnections = hosted.linkActivity?.().wsConnectionsOpen;
      if (openConnections === undefined || openConnections > 0) return undefined;
      return (async () => {
        try {
          const response = await host.request<{ status?: unknown; error?: unknown }>(
            Method.EnvironmentStatus, { environmentId: hostedEnvironmentId },
            { timeoutMs: HOSTED_ENVIRONMENT_STATUS_TIMEOUT_MS },
          );
          if (response.status !== 'disconnected' && response.status !== 'unknown') return;
          log.warn('codex: hosted execution environment is not connected; registering it again', {
            status: response.status,
            ...(typeof response.error === 'string' ? { error: response.error.slice(0, 300) } : {}),
          });
          await addHostedEnvironment();
        } catch (error) {
          log.warn('codex: hosted execution environment check failed', { error: String(error) });
        }
      })();
    }

    /**
     * thread/start、thread/resume、turn/start 的等待上限。设备托管且宿主提供了隧道往来记录时，链路上
     * 还有往来就顺延(见 HOSTED_THREAD_RPC_IDLE_MS)；其它会话保持固定 60s。
     */
    // Local handle identity only; never serialized into native RPC params.
    const threadOwner = {};
    startup.threadCleanup = async () => {
      let released = false;
      try {
        if (subscription) {
          await subscription.release();
          subscription = null;
          released = true;
        }
        return (await host.releaseUncommittedThreadOwner?.(threadOwner) ?? false) || released;
      } catch (error) {
        // An uncertain native writer cannot safely be unloaded by another RPC.
        // Reuse confirmed retirement only once no other task/lease owns the host.
        if (!hosted && !opts.remoteHostId && !startup.customContext
          && await retireCapturedHostAfterThreadCleanupFailure('Codex unpublished task cleanup failed')) return true;
        throw error;
      } finally {
        if (registeredRootCodexThreadId) unregisterCodexMcpContext(registeredRootCodexThreadId);
        unregisterDescendantCodexMcpContexts();
        closeCodexMcpInstance();
        releaseHostBindingLeaseIfNeeded();
        eventQueue.end();
      }
    };
    let threadReleaseProof: Promise<void> | undefined;
    startup.whenThreadReleased = () => threadReleaseProof ??= host.whenThreadOwnerReleased(threadOwner);
    function criticalThreadRpcOptions(method?: typeof Method.TurnStart): { timeoutMs: number; extendWhileProgress?: RequestProgressDeadline } {
      const linkActivity = hosted?.linkActivity;
      if (!linkActivity) return { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS };
      return {
        timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS,
        extendWhileProgress: {
          lastProgressAt: () => linkActivity().lastActivityAt,
          ...(method === Method.TurnStart ? { lastApprovalAt: () => linkActivity().lastWalkApprovalAt } : {}),
          idleMs: HOSTED_THREAD_RPC_IDLE_MS,
          maxMs: HOSTED_THREAD_RPC_MAX_MS,
          describe: () => describeDeviceHostedLinkActivity(linkActivity()),
        },
      };
    }

    function profileLifecycleRpcOptions(): { timeoutMs: number; extendWhileProgress?: RequestProgressDeadline } {
      // Profile refresh/replacement has its own acceptance wrapper. Keep the
      // historical short bound for local sessions; hosted sessions follow the
      // same progress-aware deadline as thread/start (old wiring without tunnel
      // activity records keeps the fixed 60s bound).
      if (!hosted) return { timeoutMs: PROFILE_LIFECYCLE_ACK_TIMEOUT_MS };
      return criticalThreadRpcOptions();
    }

    function currentThreadWorkspaceConfig(contextLimit = currentContextLimit(), useTargetBudget = false): Pick<
      ThreadStartParams,
      | 'approvalPolicy'
      | 'approvalsReviewer'
      | 'sandbox'
      | 'permissions'
      | 'runtimeWorkspaceRoots'
      | 'config'
    > {
      const { approvalPolicy, approvalsReviewer, sandbox } = currentApprovalConfig();
      const permissionProfile = currentWorkspacePermissionProfile();
      const threadContextWindow = effectiveThreadContextWindow(contextLimit);
      const config = {
        // Apply transport defaults before the per-session Bot capability policy.
        ...(hardReadOnly ? {} : readSessionMcpConfig()),
        ...capabilityRoutingConfig,
        ...customProviderThreadConfig,
        ...(opts.confirmHostedRuntimeSelection ? {
          model_reasoning_effort: clampEffortForCodex(mutableCatalogModel ?? mutableModel, opts.effort ?? null) ?? 'none',
        } : {}),
        // Install while the thread is created/resumed: a later switch to Auto
        // changes the turn reviewer without rebuilding this thread config.
        ...nativeContinuationConfig,
        // Cindy owns goal dispatch, budgets and pause/resume. A native goal
        // starts a second continuation loop whose turns bypass Session.send
        // and lose the Host origin after the first terminal event.
        'features.goals': false,
        ...taskShellEnvConfig,
        ...commandRustLogConfig,
        // Keep companion memory (both V1 and V2 project teammates) in its own Cindy memory
        // folder rather than Codex's native <CODEX_HOME>/memories/ store.
        ...(opts.botRuntimeProfile || opts.makerMemorySwitchOwned ? {
          'memories.generate_memories': false,
          'memories.use_memories': false,
        } : {}),
        ...(permissionProfile === READONLY_REFERENCES_PERMISSION_PROFILE
          ? readonlyReferencesConfig()
          : {}),
        ...(hardReadOnly ? reviewPermissionsConfig : {}),
        // Workspace routing reloads retained config without thread/start's RPC
        // overrides (Codex 0.156+). Keep the selected permission syntax in that
        // config too, otherwise our profile definitions have no default and
        // native account routing fails before the first model request.
        ...(readonlyReferenceDirsSupported
          ? permissionProfile
            ? { default_permissions: permissionProfile }
            : { sandbox_mode: sandbox }
          : {}),
        ...(hardReadOnly
          ? {
              // Keep project instructions inside the approved Review root.
              // An empty marker list stops Codex from walking above cwd while
              // still loading an AGENTS.md located in cwd itself.
              ...(process.platform === 'win32' ? {} : { project_root_markers: [] }),
              // Windows native sandboxes cannot enforce this split read scope.
              // Keep the deny policy, and route evidence reads through the host.
              // Native AGENTS discovery also invokes that incompatible sandbox.
              ...(process.platform === 'win32' ? {
                project_doc_max_bytes: 0,
                'features.shell_tool': false,
                'features.unified_exec': false,
                'features.shell_snapshot': false,
                'features.view_image': false,
                'features.code_mode': false,
                'features.code_mode_only': false,
                'features.js_repl': false,
                'features.browser_use': false,
                'features.browser_use_external': false,
                'features.computer_use': false,
                'features.image_generation': false,
                'features.multi_agent_v2': false,
              } : {}),
              web_search: 'disabled',
              'features.apps': false,
              'features.hooks': false,
              'features.multi_agent': false,
              'features.remote_plugin': false,
            }
          : {}),
        // 受邀者：固定关闭本机的插件 / hooks / connectors / 记忆，再按功能清单关闭白名单之外的 Codex 功能；
        // 不含 mcp_servers.* 键，经隧道的 MCP(readHostedMcpConfig)保持启用。联网搜索不变。
        ...(hostedGuest ? { ...CODEX_DEVICE_HOSTED_GUEST_THREAD_CONFIG, ...hostedGuestFeatureConfig } : {}),
        // Review and guest hosts omit Cindy's local MCP bridge. Their isolation
        // config disables only discovered transports; guests use controller
        // tunnels. Executor providers must not create or disable a guest entry.
        // 设备托管：只停用本机确实配置了的 cindy_memory(没有传输配置的空条目会让 Codex 拒绝配置)。
        // A bare `enabled` override for a server the host never bridged makes Codex
        // reject the whole thread ("invalid transport in mcp_servers.cindy_memory").
        // Hosts without the memory bridge (for example cindy-host) must omit it.
        ...(!reviewMode && !hostedGuest && !opts[LOCAL_AGENT_CLIENT] && !makerMemoryEnabled && !isolatedBotProfile(opts.botRuntimeProfile)
          && (hostedLocalMcpNames.includes('cindy_memory') || memoryBridgeAvailable)
          ? { 'mcp_servers.cindy_memory.enabled': false }
          : {}),
        // Local custom-context hosts carry per-model budgets in their catalog.
        // Global overrides hide the previous model's larger window from native
        // downshift compaction. SSH and the separate host-tools-only catalog
        // still need thread-scoped config, as does a resume without an eligible previous model. A changed
        // explicit limit on this same live model uses the existing cold-resume
        // refresh; switching models reloads the catalog and drops that override.
        ...(typeof threadContextWindow === 'number' && threadContextWindow > 0
          && (useTargetBudget || !usesCustomContextHost || localToolCatalog || threadContextWindow !== initialCustomContextWindow)
          ? {
              model_context_window: Math.floor(threadContextWindow),
              model_auto_compact_token_limit: Math.max(
                1,
                Math.floor(threadContextWindow * ((currentCompactionPct() ?? 90) / 100)),
              ),
            }
          : {}),
      };
      const shared = {
        approvalPolicy,
        ...(approvalsReviewer ? { approvalsReviewer } : {}),
        // 设备托管：工作区根随 exec-server 环境下发，本机线程不设本地根。
        ...(readonlyReferenceDirsSupported && !hosted
          ? {
              runtimeWorkspaceRoots: runtimeWorkspaceRoots(),
            }
          : {}),
        ...(hostedEnvironmentParams()),
        ...(Object.keys(config).length > 0 ? { config } : {}),
      };
      if (permissionProfile) {
        return {
          ...shared,
          permissions: permissionProfile,
        };
      }
      return { ...shared, sandbox };
    }

    function currentTurnWorkspaceConfig(): Pick<
      TurnStartParams,
      | 'approvalPolicy'
      | 'approvalsReviewer'
      | 'sandboxPolicy'
      | 'runtimeWorkspaceRoots'
    > {
      // A policy turn must make execution observable to the host. Read-only +
      // untrusted routes command/file escalations through the request handlers;
      // those handlers auto-accept non-forced actions in Auto mode.
      const turnApprovalConfig: CodexPermissionConfig = hardReadOnly
        ? { approvalPolicy: 'never', sandbox: 'read-only' }
        : activeTurnPermissionPolicy && mutablePermissionMode !== 'bypassPermissions'
          ? {
            approvalPolicy: 'untrusted',
            sandbox: 'read-only',
          }
          : currentApprovalConfig();
      const { approvalPolicy, approvalsReviewer, sandbox } = turnApprovalConfig;
      const shared = {
        approvalPolicy,
        ...(approvalsReviewer ? { approvalsReviewer } : {}),
        ...(readonlyReferenceDirsSupported && !hosted
          ? { runtimeWorkspaceRoots: runtimeWorkspaceRoots() }
          : {}),
        ...(hostedEnvironmentParams()),
      };
      if (
        currentWorkspacePermissionProfile() !== undefined &&
        (hardReadOnly || !activeTurnPermissionPolicy || mutablePermissionMode === 'bypassPermissions')
      ) {
        // The profile was selected on thread/start or thread/resume. Repeating
        // the selector here makes Codex 0.145.0 reload its base config (which
        // does not contain our per-thread definition) and reject turn/start
        // with "default_permissions requires a `[permissions]` table".
        if (!workspacePermissionProfileActive) {
          throw new Error(
            'Codex workspace permission profile is not active for this thread; restore it with thread/resume before turn/start',
          );
        }
        return shared;
      }
      return {
        ...shared,
        sandboxPolicy: sandboxModeToPolicy(
          sandbox,
          [...new Set([...codexExtraWritableRoots, ...mutableWritableDirs])],
        ),
      };
    }

    /**
     * 计划模式的 turn/start collaborationMode 装配:
     *  - 开启 → mode:'plan' + developer_instructions:null (server 注入官方内置 plan 指令);
     *  - 关闭但线程进过 plan → 持续发 mode:'default' 复位 (sticky 语义, 见 protocol.ts)。
     *    首个退出 default turn 用 developer_instructions:null, 让 app-server 注入
     *    官方 Default Mode marker 覆盖历史里的 Plan Mode marker; 之后用 ''
     *    避免重复注入, 与从未进过 plan 的线程行为保持接近;
     *  - 常规线程 → undefined, turn 参数与旧版逐字节一致 (不影响既有会话)。
     * settings.model / reasoning_effort 必须带当前 mutable 值 — collaborationMode
     * 对 model/effort 有覆盖优先级, 缺省会把用户的模型选择顶掉。
     */
    function collaborationModeForTurn(
      planThisTurn: boolean,
      continuePlanCycleThisTurn = planCycleActive,
    ): CollaborationModeParam | undefined {
      // 只由「本 turn 意图(per-send 快照/消耗武装态的结果) + 进行中的循环」驱动,
      // **不**读武装态 mutablePlanMode —— 排队普通消息(快照 false)派发时武装态
      // 可能为 true(用户为未来消息重新勾选), 不能影响本 turn 的线上参数。
      if (planThisTurn || continuePlanCycleThisTurn) {
        return {
          mode: 'plan',
          settings: {
            model: mutableModel,
            reasoning_effort: currentWireEffort() ?? null,
            developer_instructions: null,
          },
        };
      }
      if (threadTouchedPlanMode) {
        const developerInstructions = planModeDefaultMarkerNeeded ? null : '';
        return {
          mode: 'default',
          settings: {
            model: mutableModel,
            reasoning_effort: currentWireEffort() ?? null,
            developer_instructions: developerInstructions,
          },
        };
      }
      return undefined;
    }

    const toTurnInput = async (
      content: UserMessage['content'],
      pinnedSkill?: PinnedSkillInvocation,
      sourceContent?: UserMessage['content'],
      menuSkillName?: string,
    ): Promise<UserInput[]> => {
      const isLocal = !opts.remoteHostId && !hosted;
      const selectedName = isLocal ? menuSkillName : undefined;
      const unavailableSkill = () => new Error(
        "The selected Codex skill is unavailable. Refresh the skill menu before sending again.",
      );
      if (hardReadOnly) {
        if (selectedName && !pinnedSkill) throw unavailableSkill();
        if (pinnedSkill) {
          throw new Error('A pinned Skill invocation is not allowed in review mode');
        }
        await assertReviewMessageContentPaths(content, opts.workingDir, reviewReadGrants);
        // Review never resolves leading slash text as a user/project Skill. Its
        // prompt and evidence must stay independent from task customizations.
        return toAppServerInput(content, opts.workingDir);
      }
      if (typeof content !== 'string' && (!selectedName || pinnedSkill)) {
        if (pinnedSkill) {
          throw new Error('A pinned Skill invocation requires a text command');
        }
        return toAppServerInput(content, opts.workingDir);
      }

      const firstText = (value: UserMessage['content'] | undefined) => typeof value === 'string'
        ? value : value?.find((block) => block.type === 'text')?.text;
      const wireText = firstText(content) ?? '';
      const sourceText = pinnedSkill && typeof sourceContent === 'string' ? sourceContent : wireText;
      const wireSlash = parseLeadingSlashToken(sourceText.trim());
      const sourceSlash = selectedName && !pinnedSkill ? parseLeadingSlashToken(firstText(sourceContent)?.trim() ?? '') : null;
      const slash = sourceSlash?.name.toLowerCase() === selectedName?.toLowerCase() && sourceSlash
        ? sourceSlash : wireSlash;
      if (pinnedSkill) {
        const normalizedSlashName = slash?.name.toLowerCase();
        const normalizedSkillName = pinnedSkill.name.toLowerCase();
        if (
          !slash
          || (normalizedSlashName !== normalizedSkillName
            && normalizedSlashName !== `skill:${normalizedSkillName}`)
        ) {
          throw new Error('The pinned Skill does not match the dispatched command');
        }
        const inputs: UserInput[] = [{
          type: 'skill',
          name: pinnedSkill.name,
          path: pinnedSkill.path,
        }];
        // Authenticate the command from Host-owned source text, but assemble the
        // prompt from the wire text. Notes can precede the command and library
        // mappings can follow it; neither may disappear when using a pinned Skill.
        if (typeof content !== 'string') throw new Error('A pinned Skill invocation requires a text command');
        const wireSlash = parseLeadingSlashToken(content.trim());
        const prompt = (wireSlash?.name.toLowerCase() === normalizedSlashName
          ? wireSlash.rest
          : content).trim();
        if (prompt) inputs.push({ type: 'text', text: prompt });
        return inputs;
      }
      if (selectedName && slash?.name.toLowerCase() !== selectedName.toLowerCase()) throw unavailableSkill();
      if (!slash) return toAppServerInput(content, opts.workingDir);

      // Hosted guests may only invoke skills from their own allowed roots.
      const select = (skills: SkillMetadata[]) => selectInvocableCodexSkill(
        guestSkillAllowed ? skills.filter((candidate) => guestSkillAllowed(candidate.path, candidate.scope)) : skills,
        slash.name,
      );
      let skill: SkillMetadata | undefined;
      try {
        const { skills } = await listSessionSkills(undefined, undefined, isLocal ? items => !select(items) : undefined);
        skill = select(skills);
      } catch (err) {
        log.warn('failed to resolve leading slash as Codex skill', { name: slash.name, error: String(err) });
      }
      if (!skill) {
        if (selectedName) throw unavailableSkill();
        return toAppServerInput(content, opts.workingDir);
      }

      const inputs: UserInput[] = [{ type: 'skill', name: skill.name, path: skill.path }];
      const sameCommand = wireSlash?.name.toLowerCase() === slash.name.toLowerCase();
      const defaultPrompt = skill.interface?.defaultPrompt?.trim() || '';
      if (typeof content !== 'string') {
        const textIndex = content.findIndex((block) => block.type === 'text');
        const argument = (sameCommand ? wireSlash?.rest.trim() : undefined) || defaultPrompt;
        const remaining = sameCommand
          ? content.flatMap((block, index) => index !== textIndex ? [block] : argument ? [{ type: 'text' as const, text: argument }] : [])
          : content;
        if (remaining.length) inputs.push(...await toAppServerInput(remaining, opts.workingDir));
      } else {
        const prompt = (sameCommand ? wireSlash?.rest.trim() : content.trim()) || defaultPrompt;
        if (prompt) inputs.push({ type: 'text', text: prompt });
      }
      return inputs;
    };

    // Resolve the canonical history before asking a new account host about a thread
    // it has not loaded yet. The same path must be used for metadata and resume.
    let preparedResumePath: string | void = undefined;
    // 受邀者不按 id 到本机用户的 Codex / Codex App 历史里查找与导入线程。
    if (opts.resumeSessionId && isLikelyValidThreadId(opts.resumeSessionId)
      && this.deps.prepareCodexResumeSession && !opts.remoteHostId && !hostedGuest) {
      try {
        preparedResumePath = accountSessionHost && sessionCodexHome
          ? await this.deps.prepareCodexResumeSession(opts.resumeSessionId, { codexHome: sessionCodexHome, providerId: accountProviderId })
          : await this.deps.prepareCodexResumeSession(opts.resumeSessionId);
      } catch (e) {
        if (accountSessionHost || sessionStorage?.rolloutPath || e instanceof CodexResumePreparationBlockedError) {
          releaseHostBindingLeaseIfNeeded();
          throw e;
        }
        log.warn('prepareCodexResumeSession failed, continuing to thread/resume', {
          resumeSessionId: opts.resumeSessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    // Native resume reports "no rollout" for both unused threads and deleted
    // history. Metadata survives a missing file, so check the original native
    // index before permitting the existing unused-thread fallback.
    const indexedRolloutMissing = !!sessionStorage?.rolloutPath && !preparedResumePath;
    type StoredThread = { id: string; model?: string | null; modelProvider?: string };
    let storedThread: Promise<{ thread: StoredThread }> | undefined;
    const readStoredThread = (id: string) => storedThread ??= host.request<{ thread: StoredThread }>(
      'thread/read', { threadId: id, includeTurns: false }, { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
    );
    let indexedThreadAbsent = false;
    let indexedModelProvider: string | undefined;
    if (indexedRolloutMissing && opts.resumeSessionId) {
      try {
        const { thread } = await readStoredThread(opts.resumeSessionId);
        if (thread.id !== opts.resumeSessionId) {
          throw new CodexResumePreparationBlockedError('Codex native metadata does not match indexed history');
        }
        indexedModelProvider = thread.modelProvider;
      } catch (error) {
        if (!isExactUnloadedThreadReadError(error, opts.resumeSessionId)) {
          releaseHostBindingLeaseIfNeeded();
          throw error;
        }
        indexedThreadAbsent = true;
      }
    }
    if (localSummaryProvider && opts.resumeSessionId && isLikelyValidThreadId(opts.resumeSessionId)) {
      // Native modelProvider is durable thread metadata. Read it before overriding
      // resume defaults so recovery survives closing/reopening this same task.
      try {
        const savedProvider = indexedRolloutMissing
          ? indexedModelProvider
          : preparedResumePath
          ? await readCodexRolloutModelProvider(preparedResumePath, opts.resumeSessionId)
          : (await readStoredThread(opts.resumeSessionId)).thread.modelProvider;
        if (savedProvider === localSummaryProvider && serverCompactionPreference !== true) {
          threadModelProvider = localSummaryProvider;
        }
      } catch (error) {
        // Let the existing resume path recover an unused thread without a rollout.
        // Other read failures must not silently reset a saved summary identity.
        if (preparedResumePath || !isExactUnloadedThreadReadError(error, opts.resumeSessionId)) {
          releaseHostBindingLeaseIfNeeded();
          throw error;
        }
      }
    }

    // A persisted summary fallback can differ from the initial route. No task
    // writer/subscription exists yet, so align the process before loading it.
    await host.selectModelProvider?.(threadModelProvider);

    /**
     * 本 thread 的 Responses 请求是否走 WebSocket。
     *
     * 先要求 thread 选了 OpenAI 身份 provider，再服从本 app-server 启动时冻结的
     * `supports_websockets` 能力。独立子代理 Provider 路由不会整体关闭该能力；proxy
     * 只对命中路由的子 thread 回 426，使其按会话降到 HTTP，父 thread 仍走 WS。
     *
     * 单独起名是为了把「选没选 provider」和「实际走不走 WS」分开，避免 prompt 注入
     * 通道错误地只看 provider 身份。
     */
    let threadUsesWebSocket = threadModelProvider !== localSummaryProvider
      && !customProviderThreadPolicy.dynamicIdentity
      && !cindyProviderRemoteCompaction
      && !!threadModelProvider
      && threadModelProvider === host.getRemoteCompactionProviderId?.()
      && (host.getOpenAiWebSocketsEnabled?.() ?? true);

    /**
     * proxy 的 registry 注入通道本 thread 是否可用。
     *
     * 除 host 侧条件外还要求**本 thread 不走 WebSocket**:proxy 的 WS 通道只做 socket
     * 级透传、看不到请求体,registry 注入不会生效。这类 thread 必须改走 codex 原生的
     * developerInstructions 字段(下面 thread/start 与 thread/resume 的
     * `!useProxyChannel` 分支)。
     *
     * 刻意复用 threadUsesWebSocket 这一个判定,不另立一套「是不是订阅直连」的推导 ——
     * 两处推导迟早漂移,而漂移的后果是 prompt 静默丢失(既不注入 registry、也不写
     * developerInstructions)。
     */
    const isCodexProxyChannelReady = (): boolean =>
      hostUsesCodexProxy
      && !threadUsesWebSocket
      && typeof this.deps.registerCodexSystemPromptForThread === 'function';

    let registeredDeveloperInstructions = '';
    let codexProxyPromptRegistered = false;
    const registerCodexDeveloperInstructions = (threadId: string, text: string): void => {
      registeredDeveloperInstructions = text;
      const register = this.deps.registerCodexSystemPromptForThread;
      if (!register) return;
      const subagentRoute = host.getSubagentRoute?.();
      const smartSubagentRoutes = host.getSmartSubagentRoutes?.();
      register({
        sessionId: sid,
        threadId,
        text,
        ...(subagentRoute ? { subagentRoute } : {}),
        // 共享的 app-server 目录不带档位。只有存档或当轮显式选过的档位
        // 才交给宿主：宿主会用它给本线程的智能路由盖章。目录默认 high
        // 不算已选，留空后宿主不盖章，子代理保留自己选的档位。
        ...(smartSubagentRoutes
          ? {
              smartSubagentRoutes,
              ...(hasSelectedEffort ? { reasoningEffort: mutableEffort ?? undefined } : {}),
            }
          : {}),
      });
      codexProxyPromptRegistered = true;
    };
    const refreshCodexAutoReviewerRoute = (targetThreadId: string): void => {
      const routeCredentialMode = this.deps.isCodexAccountProvider?.(mutableProviderId) ? 'oauth-bearer' : resolveAgentCredentialMode({
        agentKind: 'codex',
        providerId: mutableProviderId,
        model: mutableModel,
      }) ?? sessionCredentialMode;
      nativeApprovalsReviewerRouteSupported =
        !nativeAutoReviewUnavailable && routeCredentialMode === 'oauth-bearer';
      approvalsReviewerRouteSupported = nativeApprovalsReviewerRouteSupported;
      log.debug('codex Auto reviewer route refreshed', {
        threadId: prefixId(targetThreadId),
        providerId: mutableProviderId ?? null,
        model: mutableModel,
        native: approvalsReviewerRouteSupported,
      });
    };

    // ── thread/start 或 thread/resume ────────────────────────────────────────
    // 防御: resumeSessionId 偶尔会是上次失败 session 残留的占位 ('<failed>' / '<pending>')
    // 或非 UUID 格式 — server 直接 -32600 invalid thread id, 整个 session 起不来。
    // 看到不像 UUID 就走新 thread/start, 不让 ghost id 阻塞用户。
    if (opts.resumeSessionId && !isLikelyValidThreadId(opts.resumeSessionId)) {
      log.warn('resumeSessionId looks invalid, falling back to thread/start', {
        resumeSessionId: opts.resumeSessionId,
      });
    }
    // 受邀者(另一个账号)的托管会话不带本机的插件清单(本机用户的配置)。
    // 远端 Codex 的 workingDir 属于 SSH 主机，本地插件目录停用偏好无法可靠匹配；
    // 远端 SSH remote-forward 只下发白名单 MCP，固定 cindy ghost server 不在其中，
    // 因此与 Claude 远端路径一致地 fail-closed，不把召回清单注入到不可达会话。
    // 设备托管(含受邀者)用任务所在电脑给的花名册：插件工具在那台，本机装的插件不进这个任务。
    const localGhostRoster = () => this.deps.getGhostRosterPrompt?.({ workingDir: opts.workingDir }) ?? '';
    const ghostRosterPrompt = opts.remoteHostId || reviewMode || isolatedBotProfile(opts.botRuntimeProfile)
      ? ''
      : hosted
        ? deviceHostedGhostRoster(hosted, opts.ghostRosterSnapshot, localGhostRoster)
        : localGhostRoster();
    if (memoryPrepPromise) {
      try {
        const prepared = await awaitCodexRouteSelection(memoryPrepPromise, startupRouteSignal);
        assertCurrentHost('maker memory load');
        memoryScopeKey = prepared.scopeKey;
        makerMemoryRules = prepared.rules;
        makerMemoryIndex = prepared.index;
        memoryFlushController = prepared.flushController;
      } catch (error) {
        releaseHostBindingLeaseIfNeeded();
        throw error;
      }
    }
    const developerInstructionParts = {
      answerDeliveryPrompt: reviewMode ? undefined : this.deps.runtimeConfig.answerDeliveryPrompt,
      makerMemoryRules,
      ghostRosterPrompt,
      // 本机任务逐字保持原值；设备托管时在末尾加上「项目在哪台电脑」的说明。
      runtimeSystemPrompt: hosted
        ? [
            isolatedBotProfile(opts.botRuntimeProfile) ? undefined : this.deps.runtimeConfig.systemPrompt,
            deviceHostedEnvironmentNote(hosted, opts.workingDir),
          ].filter((part): part is string => !!part && part.trim().length > 0).join('\n\n')
        : isolatedBotProfile(opts.botRuntimeProfile)
          ? undefined
          : this.deps.runtimeConfig.systemPrompt,
      makerMemoryIndex,
      botProfilePrompt: reviewMode ? undefined : opts.botProfilePrompt,
      botProfileContextPrompt: reviewMode ? undefined : opts.botProfileContextPrompt,
      botUserProfilePrompt: reviewMode ? undefined : opts.botUserProfilePrompt,
      userPrompt: reviewMode || isolatedBotProfile(opts.botRuntimeProfile) ? undefined : opts.userPrompt,
    };
    const developerInstructions = buildCodexDeveloperInstructions(developerInstructionParts);
    const logStartupContextFootprint = (config: ThreadStartParams['config']) => {
      const mcpServerNames = Object.keys(config ?? {}).flatMap((key) => {
        const match = /^mcp_servers\.([A-Za-z0-9_-]+)\.(?:url|command)$/.exec(key);
        if (!match || config?.[`mcp_servers.${match[1]}.enabled`] === false) return [];
        return [match[1]];
      });
      log.info('session startup context footprint', {
        ...buildStartupContextFootprint({
          engine: 'codex',
          sessionMode: deriveContextSessionMode({
            reviewMode,
            remoteHostId: opts.remoteHostId,
            isolatedBot: !!isolatedBotProfile(opts.botRuntimeProfile),
            hostedGuest,
          }),
          mcpServerNames,
          systemBlocks: {
            answerDelivery: developerInstructionParts.answerDeliveryPrompt,
            botProfile: developerInstructionParts.botProfilePrompt,
            botProfileContext: developerInstructionParts.botProfileContextPrompt,
            botUserProfile: developerInstructionParts.botUserProfilePrompt,
            ghostRoster: developerInstructionParts.ghostRosterPrompt,
            hostSystem: developerInstructionParts.runtimeSystemPrompt,
            makerMemoryIndex: developerInstructionParts.makerMemoryIndex,
            makerMemoryRules: developerInstructionParts.makerMemoryRules,
            userPrompt: developerInstructionParts.userPrompt,
          },
        }),
        });
    };
    const useProxyChannel = isCodexProxyChannelReady();
    let threadId!: string;
    let sessionRolloutPath: string | undefined;
    const recordNativeThreadLocation = async (thread: { id: string; [key: string]: unknown }): Promise<void> => {
      if (typeof thread.path !== 'string') {
        // thread/start on a brand-new thread often has no rollout yet. Drop the
        // previous thread's path so later findRolloutPath / plan fallback cannot
        // tail the replaced history (#4994).
        sessionRolloutPath = undefined;
        return;
      }
      sessionRolloutPath = thread.path;
      // 受邀者的线程不登记进本机用户的线程位置索引(它们只在受邀者目录里)。
      if (opts.remoteHostId || !sessionCodexHome || hostedGuest) return;
      await this.deps.recordCodexThreadLocation?.(thread.id, sessionSqliteHome ?? sessionCodexHome, thread.path);
    };
    let codexThreadModelProviderId: string | undefined;
    let codexProductPromptDelivery: AgentSessionHandle['codexProductPromptDelivery'];

    const withMcpDiscoveryContext = <T>(run: () => Promise<T>): Promise<T> => {
      if (hosted || reviewMode || !sid || !opts.sessionInstanceId || !this.deps.withCodexMcpDiscoveryContext) return run();
      return this.deps.withCodexMcpDiscoveryContext({
        sessionId: sid, sessionInstanceId: opts.sessionInstanceId,
        workingDir: opts.workingDir, vendorOptions: vo,
        ...(opts.remoteHostId ? { remoteHostId: opts.remoteHostId } : {}),
      }, run);
    };

    // Configuration proves intent, not that this native thread completed MCP
    // startup. Observe only explicitly provisioned host gateways, after capability
    // isolation/disabled overrides; never probe the shared host catalog.
    let expectedMcpNeedsRecheck = false;
    let mcpRecoveryAttempts = 0;
    let mcpRecoveryNotBefore = 0;
    let orcaProbeNotBefore = 0;
    let mcpRecoveryAbort: AbortController | undefined;
    let mcpRecoveryPending: Promise<void> | null = null;
    let reportedHelperState: string | undefined;
    const expectedGatewayNames = ['cindy_helper', 'cindy', 'cindy_orca'];
    const expectedRuntimeMcpConfig = (): Record<string, unknown> | null => {
      const config = currentThreadWorkspaceConfig().config;
      if (!config || reviewMode) return null;
      const expected = expectedGatewayNames.filter(name => (name !== 'cindy_orca' || vo.orcaRole === 'lead')
        && config[`mcp_servers.${name}.enabled`] !== false
        && ['url', 'command'].some(key => {
          const value = config[`mcp_servers.${name}.${key}`];
          return typeof value === 'string' && value.trim().length > 0;
        }));
      if (!expected.length) return null;
      return Object.fromEntries(Object.entries(config).filter(([key]) => expected.some(name => key.startsWith(`mcp_servers.${name}.`))));
    };
    const readExpectedMcpTools = async (config: Record<string, unknown>, respectOrcaBackoff = false) => {
      const expected = expectedGatewayNames.filter(name => Object.keys(config).some(key => key.startsWith(`mcp_servers.${name}.`)));
      const deadline = Date.now() + 5_000;
      const reports = await Promise.all(expected.map(async name => [name,
        respectOrcaBackoff && name === 'cindy_orca' && Date.now() < orcaProbeNotBefore ? null : await readCodexThreadMcpServerTools(
          (method, params, requestOpts) => host.request(method, params, requestOpts), threadId, name, deadline - Date.now(),
        ).catch(() => undefined),
      ] as const));
      return new Map(reports);
    };
    const reportExpectedRuntimeMcpAvailability = async (
      knownReports?: Awaited<ReturnType<typeof readExpectedMcpTools>>, signal?: AbortSignal,
    ): Promise<void> => {
      const mcpConfig = expectedRuntimeMcpConfig();
      if (!mcpConfig) { expectedMcpNeedsRecheck = false; reportedHelperState = undefined; return; }
      const checkedThreadId = threadId;
      let reports: Awaited<ReturnType<typeof readExpectedMcpTools>> | undefined;
      try {
        reports = knownReports ?? await awaitCodexRouteSelection(readExpectedMcpTools(mcpConfig), signal);
      } catch {
        signal?.throwIfAborted();
        // A failed probe is not proof of missing tools. Keep that distinction,
        // and never expose transport errors containing endpoints/credentials.
      }
      if (closed || threadId !== checkedThreadId || !isCurrentHost()
        || JSON.stringify(expectedRuntimeMcpConfig()) !== JSON.stringify(mcpConfig)) return;
      if (reports?.has('cindy_orca') && reports.get('cindy_orca') === undefined) {
        orcaProbeNotBefore = Date.now() + 30_000;
      }
      expectedMcpNeedsRecheck = !reports || [...reports.values()].some(report => !report || report.state === 'failed' || report.state === 'pending');
      // A healthy helper does not prove that the plugin gateway initialized.
      // Keep its independently failed client eligible for the same cold resume.
      const helperExpected = Object.keys(mcpConfig).some(key => key.startsWith('mcp_servers.cindy_helper.'));
      if (!helperExpected) { reportedHelperState = undefined; return; }
      const report = reports?.get('cindy_helper');
      const state = report?.state ?? 'unverified';
      const ready = report?.state === 'connected' && ['list_tools', 'call_tool'].every(name => report.tools.some(tool => tool.name === name));
      if (ready) { reportedHelperState = undefined; return; }
      // Optional native servers can still be starting; do not turn async
      // discovery into an outage or restart an in-flight initialization.
      if (state === 'pending') return;
      if (reportedHelperState === state) return;
      log.warn('Codex expected helper readiness check failed', { threadId: checkedThreadId, state });
      // The helper can be usable even if the status query times out. Keep
      // the last confirmed warning until an ordinary send can check again.
      if (state === 'unverified') return;
      reportedHelperState = state;
      const message = 'cindy_helper is enabled but unavailable in this task. Task result reporting may be unavailable.';
      const code = 'CINDY_EXPECTED_HELPER_UNAVAILABLE';
      eventQueue.push({ type: 'error', data: { code, message, isTerminal: false }, source: 'codex' });
      // Recoverable error banners disappear on the next event. The existing
      // independent notice channel keeps this diagnostic in task history without
      // replacing the model's streamed reply or settling its turn.
      eventQueue.push({ type: 'text', data: { code, text: message, isFinal: true }, standaloneText: true, source: 'codex' });
    };

    let hostedThreadModelCatalog: unknown;
    const canDispatchHostedTier = async (
      model: string, provider: string, speed: AppliedRemoteRuntimeSelection['fastMode'],
    ): Promise<boolean> => {
      if (!speed) return true;
      const readTier = this.deps.supportsCodexNativeRequestTier;
      if (!sessionCodexHome || !readTier) return false;
      const checkedThread = threadId;
      const checkedWriter = host.writerCandidate;
      const catalog = host.getNativeRequestCatalog();
      if (catalog.kind === 'unconfirmed') return false;
      const pinnedCatalogPath = catalog.kind === 'pinned' ? catalog.catalogPath : undefined;
      try {
        // config/read only reads this local app-server's effective configuration.
        // model/list can refresh the live supplier catalog, so never use it here.
        const { config } = await host.request<{ config?: Record<string, unknown> }>(
          Method.ConfigRead, { includeLayers: false, cwd: opts.workingDir }, { timeoutMs: 5_000 },
        );
        if (!config || (config.model_provider ?? 'openai') !== provider) return false;
        // Config reads can see changes made after process launch. Only trust a
        // custom catalog passed to the process at spawn, never the current file.
        if ((config.model_catalog_json ?? undefined) !== pinnedCatalogPath
          || (hostedThreadModelCatalog != null && hostedThreadModelCatalog !== pinnedCatalogPath)) return false;
        const supported = await readTier({
          codexHome: sessionCodexHome,
          model,
          ...(pinnedCatalogPath ? { pinnedCatalogPath } : {}),
          tier: speed === 'ultrafast' ? 'ultrafast' : 'priority',
        });
        return supported && threadId === checkedThread && host.writerCandidate === checkedWriter && isCurrentHost();
      } catch {
        return false;
      }
    };
    let appliedHostedStartupSelection: AppliedRemoteRuntimeSelection | undefined;
    const captureHostedStartupSelection = async (reply: ThreadStartResponse | ThreadResumeResponse) => {
      if (!opts.confirmHostedRuntimeSelection) return;
      appliedHostedStartupSelection = reply.modelProvider && (!threadModelProvider || reply.modelProvider === threadModelProvider)
        ? readNativeRuntimeSelection(reply.model, reply.reasoningEffort, reply.serviceTier)
        : undefined;
      if (appliedHostedStartupSelection && !await canDispatchHostedTier(
        appliedHostedStartupSelection.model, reply.modelProvider, appliedHostedStartupSelection.fastMode,
      )) appliedHostedStartupSelection = undefined;
      if (appliedHostedStartupSelection) {
        mutableModel = appliedHostedStartupSelection.model;
        mutableEffort = appliedHostedStartupSelection.effort;
        hasSelectedEffort = mutableEffort !== null;
      }
    };
    /**
     * Start a replacement thread after the exact provider proof that the
     * persisted thread has no rollout. A thread/start id created before its
     * first accepted turn is not resumable.
     */
    const startFreshThread = async (): Promise<void> => {
      const params: ThreadStartParams = {
        cwd: opts.workingDir,
        ...currentThreadWorkspaceConfig(),
        ...(sessionDynamicTools.length > 0 ? { dynamicTools: sessionDynamicTools } : {}),
        ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
        ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
        ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
        ...(developerInstructions && !useProxyChannel ? { developerInstructions } : {}),
      };
      acquireHostBindingLeaseIfNeeded();
      assertCurrentHost('thread/start');
      // Codex answers thread/start only after its own startup work, including an
      // upstream warm-up request; keep the wait visible apart from host start-up.
      const threadStartBeganAt = Date.now();
      const resp = await withMcpDiscoveryContext(async () => {
        assertCurrentHost('thread/start dispatch');
        const response = await host.request<ThreadStartResponse>(Method.ThreadStart, params, {
          ...criticalThreadRpcOptions(), threadOwner,
          beforeDispatch: () => {
            assertCurrentHost('thread/start write');
            startup.threadDispatched = true;
          },
        });
        assertCurrentHost('thread/start');
        threadId = response.thread.id;
        // A mounted server may initialize immediately after the lease ends.
        registerRootCodexMcpContext();
        return response;
      });
      assertCurrentHost('thread/start');
      if (Object.hasOwn(resp, 'serviceTier')) {
        serviceTierState.value = normalizeServiceTier(resp.serviceTier) ?? null;
      }
      if (mutableModel === 'gpt-5' && resp.model) {
        mutableModel = resp.model;
        mutableCatalogModel = resp.model;
      }
      hostedThreadModelCatalog = params.config?.model_catalog_json;
      logStartupContextFootprint(params.config);
      await captureHostedStartupSelection(resp);
      await recordNativeThreadLocation(resp.thread);
      codexThreadModelProviderId = resp.modelProvider?.trim() || undefined;
      refreshCodexAutoReviewerRoute(threadId);
      if (hostUsesCodexProxy) {
        registerCodexDeveloperInstructions(threadId, developerInstructions);
      }
      if (useProxyChannel) {
        codexProductPromptDelivery = { threadId, historyHasProductPrompt: false };
      } else if (developerInstructions) {
        codexProductPromptDelivery = { threadId, historyHasProductPrompt: true };
        if (opts.botRuntimeProfile) {
          rememberDeliveredTeammateInstructions(this.deliveredTeammateInstructions, threadId, teammateRuntimeInstructionItem(developerInstructions).marker);
        }
      }
      sdkSessionId = threadId;
      workspacePermissionProfileActive = currentWorkspacePermissionProfile() !== undefined;
      workspacePermissionProfileFingerprint = currentWorkspacePermissionProfileFingerprint();
      threadMayHaveRollout = false;
      log.info('thread/start ok', {
        threadId,
        elapsedMs: Date.now() - threadStartBeganAt,
        model: resp.model,
        modelProvider: codexThreadModelProviderId ?? null,
        serviceTier: serviceTierState.value ?? null,
      });
    };

    /**
     * 会话中途把单个设置 (serviceTier / model / effort) 立即推给 app-server,
     * 写入后续 turn 的 sticky context — 不必等下一个 turn/start 携带 (与官方
     * Codex Desktop 的 thread/settings/update 通道对齐; experimentalApi 已恒开,
     * 0.142.0 实测支持)。
     *
     * - 门: 只在 thread 已 start (threadId 就绪) 且会话未关时发; thread/start 前的
     *   设置由首个 thread/start 携带, 不需要这条。
     * - **串行化**: 用 promise 链把多条 update 排队顺序发 (前一条 ack 后再发下一条)。
     *   renderer 单次切换会并发触发 setModel/setEffort/setFastMode, 若并发发送, server
     *   回带的 thread/settings/updated 通知会乱序到达, reconcile 出现中间态闪现 (实测过
     *   null→fast→default)。串行后 server 按序处理、通知按序回, 最终态一次到位。
     * - serviceTier 双 Option: 调用方传 'fast' (开) / null (清空); 不传该 key = 不变。
     * - 只更新根线程，子线程由原生继承；V2 禁止直接更新子线程。
     * - settings/update 失败通常只记录警告，后续 turn/start 与可信请求出口继续兜底。
     *   仅在必须禁止 Fast 且没有请求代理时抛错，避免把未受保护的发送当作成功。
     *   server 回 ack 后真正状态经 thread/settings/updated 通知回带 (见 handlers)。
     *
     * 返回本次入队任务的 promise；队列本身恢复后续任务，不吞必须执行的失败。
     */
    let settingsUpdateChain: Promise<void> = Promise.resolve();
    let hostedSettingsConfirmation: ((threadId: string, settings: ThreadSettings | undefined) => void) | undefined;
    let unconfirmedHostedSettingsWrite = false;
    const applyHostedThreadSettings = (patch: Omit<ThreadSettingsUpdateParams, 'threadId'>) => {
      const operation = settingsUpdateChain.then(async () => {
        const selectedThread = threadId;
        if (!selectedThread || closed || !codexThreadModelProviderId || unconfirmedHostedSettingsWrite
          || isTurnStartPending || handle.isTurnRunning?.()) {
          throw new Error('Codex cannot confirm settings on the current native thread');
        }
        const nativeProvider = codexThreadModelProviderId;
        const confirmation = Promise.withResolvers<ThreadSettings | undefined>();
        let rejectedTier = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await host.request<ThreadSettingsUpdateResponse>(Method.ThreadSettingsUpdate, { threadId: selectedThread, ...patch }, {
            timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS,
            beforeDispatch: () => {
              assertCurrentHost('hosted thread/settings/update');
              if (closed || threadId !== selectedThread) throw new Error('Codex native thread changed');
              hostedSettingsConfirmation = (id, settings) => {
                if (id !== selectedThread) return;
                if (!settings) rejectedTier = true;
                confirmation.resolve(settings);
              };
            },
          });
          // The RPC acknowledges submission. Only the native thread snapshot
          // proves application. Older engines may ACK without emitting one.
          timer = setTimeout(() => confirmation.resolve(undefined), 2_000);
          const settings = await confirmation.promise;
          assertCurrentHost('hosted thread/settings/updated');
          const applied = settings?.modelProvider === nativeProvider && nativeProvider === codexThreadModelProviderId
            ? readNativeRuntimeSelection(settings.model, settings.effort, settings.serviceTier)
            : undefined;
          if (!applied || !await canDispatchHostedTier(applied.model, nativeProvider, applied.fastMode)
            || rejectedTier || closed || threadId !== selectedThread || isTurnStartPending || handle.isTurnRunning?.()) {
            throw new Error('Codex did not confirm the requested native settings');
          }
          return applied;
        } finally {
          hostedSettingsConfirmation = undefined;
          clearTimeout(timer);
        }
      });
      settingsUpdateChain = operation.then(() => undefined, () => undefined);
      return operation;
    };
    const pushThreadSettings = (patch: Omit<ThreadSettingsUpdateParams, 'threadId'>, requireApplied = false): Promise<void> => {
      if (!threadId || closed) return Promise.resolve();
      const run = settingsUpdateChain.then(async () => {
        if (!threadId || closed) return; // 排到队头时再校验一次 (期间可能已 close)
        if (skipIfStaleHost('thread/settings/update')) return;
        try {
          const effectivePatch = opts.fastModePolicy?.isAllowed() === false ? { ...patch, serviceTier: null } : patch;
          // This ACK-only legacy write may still emit an untagged notification.
          // Future confirmed changes must use a fresh native thread binding.
          if (hosted) unconfirmedHostedSettingsWrite = true;
          await host.request<ThreadSettingsUpdateResponse>(Method.ThreadSettingsUpdate, { threadId, ...effectivePatch });
        } catch (e) {
          const mustApplyNative = requireApplied && !hostUsesCodexProxy;
          log.warn('thread/settings/update failed', {
            threadId,
            patchKeys: Object.keys(patch),
            mustApplyNative,
            error: e instanceof Error ? e.message : String(e),
          });
          if (mustApplyNative) throw e;
        }
      });
      settingsUpdateChain = run.catch(() => undefined);
      return run;
    };
    if (hosted && hostedEnvironmentId) {
      // 设备托管：本机 MCP 名单(全部停用，只留隧道提供的)，再把任务所在电脑的 exec-server 接成环境。
      try {
        const response = await host.request<{ config?: Record<string, unknown> }>(
          Method.ConfigRead, { includeLayers: false },
          { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
        );
        hostedLocalMcpNames = Object.keys(asRecord(asRecord(response.config).mcp_servers));
      } catch (error) {
        log.warn('codex: hosted session could not list local MCP servers', { error: String(error) });
        // 受邀者：确认不了本机 MCP 都已停用就不启动，不能让本机 MCP 留在另一个账号的会话里。
        if (hostedGuest) throw new Error(`Cannot start Codex for a shared user safely: ${String(error)}`);
      }
      if (hostedGuest) {
        // 受邀者：Codex 的功能只开白名单里的。清单取不到就不启动。
        try {
          hostedGuestFeatureConfig = codexGuestFeatureOverrides(await listCodexFeatures((cursor) => host.request(
            Method.ExperimentalFeatureList, { limit: 200, ...(cursor ? { cursor } : {}) },
            { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
          )));
        } catch (error) {
          throw new Error(`Cannot start Codex for a shared user safely: ${String(error)}`);
        }
        assertCurrentHost('experimentalFeature/list');
      }
      await addHostedEnvironment();
    }
    if (opts.resumeSessionId && isLikelyValidThreadId(opts.resumeSessionId)) {
      // Phase 3: thread/resume is the historical-session path. Only the exact
      // provider "no rollout found" response below may fall back to thread/start.
      // WS proxy 看不到请求体,不能像 HTTP registry 通道那样逐请求补 prompt。即使历史
      // marker=true,冷恢复时也必须把当前值重新写进 Codex 的 session configuration,
      // 保证自动 compact 后构建出来的 canonical developer context 仍含 Cindy 指令。
      // loaded-thread resume 在 Codex 0.145 会忽略 override；同文本仍由既有历史保留。
      const shouldSendNativeDeveloperInstructions =
        !!developerInstructions
        && !useProxyChannel
        && (!!opts.botRuntimeProfile || threadUsesWebSocket || opts.codexHistoryHasProductPrompt !== true);
      // The native catalog also describes subscription and smart-child models. Only a
      // previous root model offered by this connection may use its own larger budget.
      const providerModels = host.getContextProviderModels?.();
      let useTargetBudget = false;
      if (providerModels) {
        let previousModel: string | null | undefined;
        try {
          const { thread } = await readStoredThread(opts.resumeSessionId);
          if (thread.id === opts.resumeSessionId) previousModel = thread.model;
        } catch {
          // Old or unused threads can lack metadata. Resume handles the actual history error.
        }
        // A failed first resume may already have persisted the target in the native
        // index while the last successful turn in the rollout still used another model.
        useTargetBudget = !previousModel || previousModel === mutableCatalogModel || !providerModels.includes(previousModel);
      }
      const params: ThreadResumeParams = {
        threadId: opts.resumeSessionId,
        ...(preparedResumePath ? { path: preparedResumePath } : {}),
        ...(resumeExcludeTurnsSupported ? { excludeTurns: true } : {}),
        cwd: opts.workingDir,
        ...currentThreadWorkspaceConfig(currentContextLimit(), useTargetBudget),
        ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
        ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
        ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
        ...(shouldSendNativeDeveloperInstructions
          ? { developerInstructions }
          : {}),
      };
      try {
        acquireHostBindingLeaseIfNeeded();
        assertCurrentHost('thread/resume');
        let providerHistoryFork = false;
        const resume = () => withMcpDiscoveryContext(async () => {
          assertCurrentHost('thread/resume dispatch');
          const requestOptions = {
            ...criticalThreadRpcOptions(),
            threadOwner,
            beforeDispatch: () => {
              assertCurrentHost('thread/resume write');
              startup.threadDispatched = true;
            },
          };
          try {
            return await host.request<ThreadResumeResponse>(Method.ThreadResume, params, requestOptions);
          } catch (error) {
            if (startup.retriedResume || !hostUsesCodexProxy || opts.remoteHostId || indexedRolloutMissing
              || !isSavedModelProviderMismatch(error, threadModelProvider)) throw error;
            // New native versions forbid changing a saved thread's provider.
            // Fork the complete canonical history, keeping the Cindy task and
            // source rollout intact. Older versions retain their native resume.
            startup.threadDispatched = false;
            assertCurrentHost('provider history fork');
            const fork = await host.request<ThreadResumeResponse>(Method.ThreadFork, params, requestOptions);
            if (fork.thread.id === opts.resumeSessionId || fork.modelProvider !== threadModelProvider) {
              throw new Error('Codex did not preserve the selected provider on the history fork');
            }
            providerHistoryFork = true;
            return fork;
          }
        });
        let resp: ThreadResumeResponse;
        try {
          resp = await resume();
        } catch (error) {
          // A task can be restored before background archive projection catches up.
          // Recover only this exact native refusal, on the same host/history roots.
          // Missing indexed history must keep its existing fail-closed behavior.
          if (indexedRolloutMissing || !isExactArchivedThreadResumeError(error, opts.resumeSessionId)) throw error;
          // The native refusal proves resume did not load a writer. Restore the
          // pre-dispatch cancellation/route fence before another native request.
          startup.threadDispatched = false;
          assertCurrentHost('thread/unarchive');
          const restoredPath = await syncCodexArchiveState(
            (method, requestParams) => host.request(method, requestParams, criticalThreadRpcOptions()),
            opts.resumeSessionId, false, () => assertCurrentHost('thread/unarchive'),
          );
          await recordNativeThreadLocation({ id: opts.resumeSessionId, path: restoredPath });
          preparedResumePath = restoredPath;
          params.path = restoredPath;
          // One retry of session preparation; no user turn has been dispatched.
          resp = await resume();
        }
        assertCurrentHost('thread/resume');
        if (Object.hasOwn(resp, 'serviceTier')) {
          serviceTierState.value = normalizeServiceTier(resp.serviceTier) ?? null;
        }
        if (mutableModel === 'gpt-5' && resp.model) {
          mutableModel = resp.model;
          // 'gpt-5' 是「用 server 默认」的占位、本身不是目录条目,解析出的真实 id 才是
          // 我们能拿到的最佳目录线索(与下方 wire 规范化不同,后者不更新它)。
          mutableCatalogModel = resp.model;
        }
        if (!providerHistoryFork && (startup.retriedResume || preparedResumePath || sessionStorage?.rolloutPath) && resp.thread.id !== opts.resumeSessionId) {
          throw new Error('Codex resumed an unexpected thread');
        }
        // A missing indexed path is not permission to select an older copy by ID.
        // If it materialized during startup, only that same canonical file may resume.
        if (indexedRolloutMissing && sessionStorage?.rolloutPath) {
          if (typeof resp.thread.path !== 'string') throw new Error('Codex resumed without a history location');
          if (path.resolve(resp.thread.path) !== path.resolve(sessionStorage.rolloutPath)) {
            const [actual, expected] = await Promise.all([
              fs.realpath(resp.thread.path), fs.realpath(sessionStorage.rolloutPath),
            ]);
            if (actual !== expected) throw new Error('Codex resumed an unexpected history location');
          }
        }
        threadId = resp.thread.id;
        hostedThreadModelCatalog = params.config?.model_catalog_json;
        logStartupContextFootprint(params.config);
        await captureHostedStartupSelection(resp);
        await recordNativeThreadLocation(resp.thread);
        codexThreadModelProviderId = resp.modelProvider?.trim() || undefined;
        refreshCodexAutoReviewerRoute(threadId);
        if (hostUsesCodexProxy) {
          registerCodexDeveloperInstructions(threadId, developerInstructions);
        }
        if (useProxyChannel) {
          codexProductPromptDelivery = { threadId, historyHasProductPrompt: false };
        } else if (shouldSendNativeDeveloperInstructions) {
          codexProductPromptDelivery = { threadId, historyHasProductPrompt: true };
        }
        sdkSessionId = threadId;
        workspacePermissionProfileActive = currentWorkspacePermissionProfile() !== undefined;
        workspacePermissionProfileFingerprint = currentWorkspacePermissionProfileFingerprint();
        threadMayHaveRollout = true;
        // A historical developer message is not evidence that the current teammate
        // baseline reached the model. Native resume overrides update configuration,
        // but do not replace old model-visible instructions. Append through the
        // native history API before exposing the refreshed runtime as ready.
        if (opts.botRuntimeProfile && developerInstructions && !useProxyChannel) {
          const current = teammateRuntimeInstructionItem(developerInstructions);
          if (!await hasCurrentTeammateInstructions(sessionRolloutPath, current.marker,
            opts.remoteHostId ? this.deps.getRemoteAgentFileOps?.(opts.remoteHostId) ?? {} : undefined,
            this.deliveredTeammateInstructions.get(threadId))) {
            assertCurrentHost('thread/inject_items');
            await host.request(Method.ThreadInjectItems, { threadId, items: [current.item] }, {
              timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS,
            });
            assertCurrentHost('thread/inject_items');
          }
          rememberDeliveredTeammateInstructions(this.deliveredTeammateInstructions, threadId, current.marker);
          codexProductPromptDelivery = { threadId, historyHasProductPrompt: true };
        }
        // Resumed app-server threads may have sticky collaborationMode='plan' from
        // a previous handle whose plan cycle ended without a follow-up turn. Since
        // that sticky state lives server-side, conservatively send mode:'default'
        // on future normal turns after any successful resume.
        threadTouchedPlanMode = true;
        // excludeTurns intentionally loads no history, so we cannot prove whether
        // the persisted thread last used Plan Mode. Inject the official Default
        // marker once; markCollaborationModeAccepted() suppresses repeats.
        planModeDefaultMarkerNeeded = true;
        log.info('thread/resume ok', {
          threadId,
          model: resp.model,
          modelProvider: codexThreadModelProviderId ?? null,
          serviceTier: serviceTierState.value ?? null,
        });
      } catch (e) {
        if (!startup.threadDispatched && (e instanceof CodexRouteSelectionChangedError || startup.signal.aborted)) throw e;
        let freshThreadStarted = false;
        if (!startup.retriedResume && opts.vendorOptions?._cindyRequireNativeResume !== true
          && !preparedResumePath && (!indexedRolloutMissing || indexedThreadAbsent)
          && isExactNoRolloutThreadResumeError(e, opts.resumeSessionId)) {
          // For indexed threads, both native metadata and rollout must be absent.
          // A no-rollout error alone also occurs after persisted history is lost.
          log.info('thread/resume reported no rollout; starting a fresh thread');
          try {
            if (sessionStorage?.rolloutPath) {
              const materialized = await fs.lstat(sessionStorage.rolloutPath).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                  if (error.code === 'ENOENT') return false;
                  throw error;
                },
              );
              if (materialized) throw new CodexResumePreparationBlockedError('Codex history materialized during resume');
            }
            await startFreshThread();
            freshThreadStarted = true;
          } catch (freshStartError) {
            e = freshStartError;
          }
        }
        if (!freshThreadStarted) {
          if (e instanceof AppServerRequestTimeoutError && e.method === Method.ThreadResume
            && sid && !hosted && !opts.remoteHostId && !reviewMode && (accountSessionHost || usesCustomContextHost)
            && isCurrentHost() && this.hostActiveUseCount(currentHostKey, host, { ignoreBindingLeases: 1 }) === 0) {
            const stackSymbols = await host.sampleResumeStack().catch(() => []);
            log.warn('local thread/resume timed out before turn dispatch', {
              resumeSessionId: opts.resumeSessionId, connectionId, timeoutMs: e.timeoutMs, stackSymbols,
            });
            throw new LocalResumeTimeoutError(`Failed to resume Codex thread: ${String(e)}`);
          }
          releaseHostBindingLeaseIfNeeded();
          log.error('thread/resume failed', { error: String(e), resumeSessionId: opts.resumeSessionId });
          const message = `Failed to resume Codex thread: ${String(e)}`;
          eventQueue.push({
            type: 'error',
            data: { message, isTerminal: true },
            source: 'codex',
          });
          eventQueue.end();
          throw new Error(message);
        }
      }
    } else {
      // developerInstructions 五段拼接 (协议见 thread/start.developerInstructions):
      //   [2] MAKER_CODEX_SYSTEM_PROMPT_APPEND — maker engine (system-prompt-append.md)
      //   [3] makerMemoryRules                 — maker memory 写入规范 (条件式)
      //   [4] runtimeConfig.systemPrompt       — host runtime (host 维护的 .md)
      //   [5] makerMemoryIndex                 — 当前 workdir MEMORY.md 内容 (条件式,
      //                                          紧邻 userPrompt 高优先级, 启动时快照)
      //   [6] opts.userPrompt                  — per-call 用户级 (renderer 本地 storage,
      //                                          每次 startSession 透传, 优先级最高)
      // 段序语义与 claude-code 对齐(claude 的 [1] 是 SDK 内嵌 preset, 此处无对应段,
      // 故编号从 [2] 起、共五段)。空段被 .filter 跳过,
      // 内容为空时不发送 developerInstructions 字段。
      try {
        await startFreshThread();
      } catch (e) {
        releaseHostBindingLeaseIfNeeded();
        if (!startup.threadDispatched && (e instanceof CodexRouteSelectionChangedError || startup.signal.aborted)) throw e;
        log.error('thread/start failed', { error: String(e) });
        const message = `Failed to start Codex thread: ${String(e)}`;
        eventQueue.push({
          type: 'error',
          data: { message, isTerminal: true },
          source: 'codex',
        });
        eventQueue.end();
        throw new Error(message);
      }
    }

    const requestProfileLifecycle = <Response>({
      action,
      signal,
      request,
      onLateResolve,
    }: {
      action: 'refresh' | 'replacement';
      signal?: AbortSignal;
      request: (options: { timeoutMs: number; extendWhileProgress?: RequestProgressDeadline; threadOwner: object }) => Promise<Response>;
      onLateResolve?: (response: Response) => Promise<void> | void;
    }): Promise<Response> =>
      new Promise<Response>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const rpcOptions = profileLifecycleRpcOptions();
        // 内层 host.request 的三条边界(基准 / 静默 / 顺延封顶)都比外层接受期限多留一段
        // 晚到响应窗口, 保证任何收口路径下内层都严格晚于外层(见
        // PROFILE_LIFECYCLE_LATE_RESPONSE_GRACE_MS)。
        const lateResponseOptions: { timeoutMs: number; extendWhileProgress?: RequestProgressDeadline; threadOwner: object } = rpcOptions.extendWhileProgress
          ? {
              timeoutMs: rpcOptions.timeoutMs + PROFILE_LIFECYCLE_LATE_RESPONSE_GRACE_MS,
              threadOwner,
              extendWhileProgress: {
                ...rpcOptions.extendWhileProgress,
                idleMs: rpcOptions.extendWhileProgress.idleMs + PROFILE_LIFECYCLE_LATE_RESPONSE_GRACE_MS,
                maxMs: rpcOptions.extendWhileProgress.maxMs + PROFILE_LIFECYCLE_LATE_RESPONSE_GRACE_MS,
              },
            }
          : { timeoutMs: rpcOptions.timeoutMs + PROFILE_LIFECYCLE_LATE_RESPONSE_GRACE_MS, threadOwner };
        const startedAt = Date.now();
        let extended = false;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const resolveOnce = (value: Response) => {
          if (settled) {
            if (onLateResolve) {
              void Promise.resolve(onLateResolve(value)).catch((error) => {
                log.warn(`late workspace permission profile ${action} cleanup threw`, {
                  error: String(error),
                  threadId,
                });
              });
            }
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        };
        const rejectOnce = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const onAbort = () => {
          rejectOnce(new Error('Codex send cancelled before acceptance'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        const expire = () => {
          const progress = rpcOptions.extendWhileProgress;
          if (progress) {
            const now = Date.now();
            let last: number | null = null;
            try {
              last = progress.lastProgressAt();
            } catch {
              last = null;
            }
            const idleLeft = last === null ? 0 : progress.idleMs - (now - last);
            const capLeft = progress.maxMs - (now - startedAt);
            if (idleLeft > 0 && capLeft > 0) {
              extended = true;
              timer = setTimeout(expire, Math.min(idleLeft, capLeft));
              timer.unref?.();
              return;
            }
          }
          let detail: string | undefined;
          try {
            detail = rpcOptions.extendWhileProgress?.describe?.();
          } catch {
            detail = undefined;
          }
          const waitedMs = extended ? Date.now() - startedAt : rpcOptions.timeoutMs;
          rejectOnce(
            new Error(
              `Codex workspace permission profile ${action} did not acknowledge within ${waitedMs}ms${detail ? ` (${detail})` : ''}`,
            ),
          );
        };
        timer = setTimeout(expire, rpcOptions.timeoutMs);
        timer.unref?.();
        try {
          request(lateResponseOptions).then(
            resolveOnce,
            (error) => rejectOnce(
              error instanceof Error ? error : new Error(String(error)),
            ),
          );
        } catch (error) {
          rejectOnce(error instanceof Error ? error : new Error(String(error)));
        }
      });

    /**
     * Apply configuration in a fresh native runtime, then move the existing Cindy
     * task's subscription and registrations. Unused threads have no rollout;
     * automatic summary recovery instead forks the intact persisted history.
     */
    const replaceThreadWithCurrentProfile = async (
      signal?: AbortSignal,
      retainHistory = false,
    ): Promise<void> => {
      const previousThreadId = threadId;
      const replacementProfileFingerprint = currentWorkspacePermissionProfileFingerprint();
      const replacementServiceTierGeneration = serviceTierMutationGeneration;
      const inheritedHostBindingLease = releaseHostBindingLease !== null;
      acquireHostBindingLeaseIfNeeded();
      try {
        assertCurrentHost('workspace permission profile replacement');
        if (retainHistory) {
          const released = await releaseCurrentThreadSubscription('summary provider transition', { retireHostOnFailure: false });
          if (!released) throw staleHostError('summary provider transition');
          await host.selectModelProvider?.(threadModelProvider);
          assertCurrentHost('summary provider transition');
        }
        const resp = await requestProfileLifecycle<ThreadStartResponse>({
          action: 'replacement',
          signal,
          request: (options) => withMcpDiscoveryContext(() => host.request<ThreadStartResponse>(retainHistory ? Method.ThreadFork : Method.ThreadStart, {
            ...(retainHistory ? { threadId: previousThreadId, excludeTurns: true } : {}),
            cwd: opts.workingDir,
            // Recovery belongs to the running send, whose catalog/window is already frozen.
            ...currentThreadWorkspaceConfig(retainHistory ? appliedContextLimit : undefined),
            // Fork inherits the source tools; only thread/start accepts their registration.
            ...(!retainHistory && sessionDynamicTools.length > 0 ? { dynamicTools: sessionDynamicTools } : {}),
            ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
            ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
            ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
            ...(developerInstructions && !useProxyChannel ? { developerInstructions } : {}),
          }, options)),
          onLateResolve: async (lateResp) => {
            const lateThreadId = lateResp.thread.id;
            if (lateThreadId === previousThreadId) return;
            const cleaned = await unsubscribeDetachedThread(
              lateThreadId,
              'late profile replacement cleanup', !retainHistory,
            );
            if (!cleaned) return;
            log.debug('discarded late unused profile replacement', {
              previousThreadId,
              threadId: lateThreadId,
            });
          },
        });
        assertCurrentHost('workspace permission profile replacement');
        const nextThreadId = resp.thread.id;
        await recordNativeThreadLocation(resp.thread);
        if (closed) {
          await unsubscribeDetachedThread(
            nextThreadId,
            'profile replacement cleanup after close', !retainHistory,
          );
          throw new Error('Codex session closed during workspace permission profile replacement');
        }
        if (
          Object.hasOwn(resp, 'serviceTier') &&
          replacementServiceTierGeneration === serviceTierMutationGeneration
        ) {
          serviceTierState.value = normalizeServiceTier(resp.serviceTier) ?? null;
        }
        if (retainHistory && resp.modelProvider !== localSummaryProvider) {
          await unsubscribeDetachedThread(nextThreadId, 'summary fallback identity mismatch', false);
          throw new Error('Codex did not apply the summary compaction provider');
        }
        codexThreadModelProviderId = resp.modelProvider?.trim() || undefined;
        if (nextThreadId !== previousThreadId) {
          const released = await releaseCurrentThreadSubscription(
            retainHistory ? 'summary fallback release' : 'unused profile replacement release', { retireHostOnFailure: !retainHistory },
          );
          if (!released) {
            throw staleHostError('workspace permission profile replacement cleanup');
          }
          unregisterCodexMcpContext(previousThreadId);
          if (closed) {
            await unsubscribeDetachedThread(
              nextThreadId,
              'profile replacement cleanup after concurrent close', !retainHistory,
            );
            throw new Error('Codex session closed during workspace permission profile replacement');
          }
          threadId = nextThreadId;
          sdkSessionId = nextThreadId;
          if (retainHistory) {
            // A native fork replays the inherited cumulative usage snapshot.
            // Carry its accepted cursor before subscribing to buffered frames.
            const cursor = acceptedUsageTotalByThread.get(previousThreadId);
            if (cursor) acceptedUsageTotalByThread.set(nextThreadId, {
              generation: cursor.generation, total: { ...cursor.total },
            });
          }
          subscription = host.subscribeThread(threadId, handlers, threadOwner);
          registerRootCodexMcpContext();
          refreshCodexAutoReviewerRoute(threadId);
          eventQueue.push({ type: 'session_id', data: sdkSessionId, source: 'codex' });
          if (replacementServiceTierGeneration !== serviceTierMutationGeneration) {
            // setFastMode() updated the old thread while thread/start was
            // pending. turn/start still carries the current value; reapply the
            // sticky thread setting without blocking dispatch.
            void pushThreadSettings({ serviceTier: serviceTierState.value ?? null });
          }
        }
        if (hostUsesCodexProxy) {
          registerCodexDeveloperInstructions(threadId, developerInstructions);
        }
        if (useProxyChannel) {
          codexProductPromptDelivery = { threadId, historyHasProductPrompt: false };
        } else {
          codexProductPromptDelivery = developerInstructions
            ? { threadId, historyHasProductPrompt: true }
            : undefined;
        }
        workspacePermissionProfileActive = replacementProfileFingerprint !== null;
        workspacePermissionProfileFingerprint = workspacePermissionProfileActive
          ? replacementProfileFingerprint
          : null;
        threadMayHaveRollout = retainHistory;
        await reportExpectedRuntimeMcpAvailability();
        log.debug('thread replaced with workspace permission profile', {
          previousThreadId,
          threadId,
          referenceRoots: mutableExtraDirs.length,
        });
      } finally {
        if (!inheritedHostBindingLease) releaseHostBindingLeaseIfNeeded();
      }
    };

    /**
     * turn/start cannot select a profile that only exists in this thread's
     * per-request config. Most turns simply inherit the profile selected by
     * thread/start. A live thread only needs a refresh after it previously used
     * a sandboxPolicy (for example Full access), or when references are added
     * to a thread that started without them.
     */
    const ensureWorkspacePermissionProfileForNextTurn = (
      signal?: AbortSignal,
    ): Promise<void> | null => {
      const desiredFingerprint = currentWorkspacePermissionProfileFingerprint();
      if (
        workspacePermissionProfileActive === (desiredFingerprint !== null) &&
        workspacePermissionProfileFingerprint === desiredFingerprint
      ) return null;
      return (async () => {
        while (true) {
          const targetFingerprint = currentWorkspacePermissionProfileFingerprint();
          if (
            workspacePermissionProfileActive === (targetFingerprint !== null) &&
            workspacePermissionProfileFingerprint === targetFingerprint
          ) return;
          if (!threadMayHaveRollout) {
            await replaceThreadWithCurrentProfile(signal);
            continue;
          }
          const resumeThreadWorkspaceConfig = currentThreadWorkspaceConfig();
          const resumeProfileFingerprint = targetFingerprint;
          const resumeServiceTierGeneration = serviceTierMutationGeneration;
          assertCurrentHost('workspace permission profile refresh');
          let resp: ThreadResumeResponse;
          try {
            resp = await requestProfileLifecycle<ThreadResumeResponse>({
              action: 'refresh',
              signal,
              request: (options) => host.request<ThreadResumeResponse>(Method.ThreadResume, {
                threadId,
                ...(resumeExcludeTurnsSupported ? { excludeTurns: true } : {}),
                cwd: opts.workingDir,
                ...resumeThreadWorkspaceConfig,
                ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
                ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
                ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
              }, options),
            });
          } catch (e) {
            if (!isExactNoRolloutThreadResumeError(e, threadId)) throw e;
            if (signal?.aborted) throw new Error('Codex send cancelled before acceptance');
            threadMayHaveRollout = false;
            await replaceThreadWithCurrentProfile(signal);
            continue;
          }
          assertCurrentHost('workspace permission profile refresh');
          if (
            Object.hasOwn(resp, 'serviceTier') &&
            resumeServiceTierGeneration === serviceTierMutationGeneration
          ) {
            serviceTierState.value = normalizeServiceTier(resp.serviceTier) ?? null;
          } else if (resumeServiceTierGeneration !== serviceTierMutationGeneration) {
            void pushThreadSettings({ serviceTier: serviceTierState.value ?? null });
          }
          codexThreadModelProviderId = resp.modelProvider?.trim() || undefined;
          workspacePermissionProfileActive = 'permissions' in resumeThreadWorkspaceConfig;
          workspacePermissionProfileFingerprint = workspacePermissionProfileActive
            ? resumeProfileFingerprint
            : null;
          threadMayHaveRollout = true;
          await reportExpectedRuntimeMcpAvailability();
          log.debug('workspace permission profile restored before turn/start', {
            threadId,
            referenceRoots: mutableExtraDirs.length,
          });
        }
      })();
    };

    // Loaded-thread resume ignores arbitrary config. Release only this thread,
    // then cold-resume its intact rollout before accepting another turn.
    const ensureContextLimitForNextTurn = (signal?: AbortSignal, forceMcpRefresh = false, reportMcpReadiness = true): Promise<void> | null => {
      const desired = currentContextLimit();
      if (desired === appliedContextLimit && !forceMcpRefresh) return null;
      return (async () => {
        if (signal?.aborted || closed) throw new Error('Codex context settings update cancelled');
        if (!threadMayHaveRollout) {
          await replaceThreadWithCurrentProfile(signal);
        } else {
          const released = await releaseCurrentThreadSubscription('context settings refresh', { retireHostOnFailure: false });
          if (!released) throw new Error('Codex context settings update could not release the thread');
          try {
            assertCurrentHost('context settings refresh');
            if (closed || signal?.aborted) throw new Error('Codex context settings update cancelled');
            const workspaceConfig = currentThreadWorkspaceConfig(desired);
            let ownsResume: () => boolean = () => false;
            const resp = await requestProfileLifecycle<ThreadResumeResponse>({
              action: 'refresh', signal,
              request: (options) => {
                const pending = host.request<ThreadResumeResponse>(Method.ThreadResume, {
                  threadId, cwd: opts.workingDir,
                  ...(resumeExcludeTurnsSupported ? { excludeTurns: true } : {}),
                  ...workspaceConfig,
                  ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
                  ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
                  ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
                  ...(developerInstructions && !useProxyChannel ? { developerInstructions } : {}),
                }, options);
                ownsResume = host.captureThreadResumeOwnership(threadId);
                return pending;
              },
              onLateResolve: async () => {
                // A new handle may already own this thread after cancellation.
                // A late recovery must not unsubscribe that replacement.
                if (host.hasThreadSubscription(threadId)) return;
                // Host defers cleanup across pending claims and restores it if they are rejected.
                await runThreadCleanupOrRetire({
                  cleanupThreadId: threadId, reason: 'late context settings refresh',
                  cleanup: () => host.unsubscribeThread(threadId, ownsResume), retireHostOnFailure: false,
                });
              },
            });
            assertCurrentHost('context settings refresh');
            if (closed || signal?.aborted || resp.thread.id !== threadId) {
              throw new Error('Codex context settings resume was not confirmed');
            }
            subscription = host.subscribeThread(threadId, handlers, threadOwner);
            registerRootCodexMcpContext();
            resetAcceptedUsageCursors('context settings refresh');
            if (reportMcpReadiness) await reportExpectedRuntimeMcpAvailability();
          } catch (error) {
            // A timed-out resume can still complete later. Close this handle so a
            // retry cannot use that loaded thread with an unconfirmed budget. The
            // saved task can reopen; the shared daemon and other tasks stay alive.
            terminateHandleAfterThreadCleanupFailure('context settings refresh failed');
            throw error;
          }
        }
        appliedContextLimit = desired;
        hasActivatedRootTurn = false;
        lastNativeContextWindow = null;
        usageTracker.setContextWindow(0);
      })();
    };

    // Native reload is process-wide. Recover only a positively failed gateway,
    // at the next ordinary send boundary, using the existing single-thread cold
    // resume. No user/tool input has been dispatched here, so none is replayed.
    const ensureExpectedMcpForNextTurn = (signal?: AbortSignal): Promise<void> | null => {
      if (mcpRecoveryPending) return mcpRecoveryPending;
      if (!expectedMcpNeedsRecheck || !threadMayHaveRollout || mcpRecoveryAttempts >= 2
        || Date.now() < mcpRecoveryNotBefore || !expectedRuntimeMcpConfig()) return null;
      const pending = (async () => {
        const abort = new AbortController();
        mcpRecoveryAbort = abort;
        const recoverySignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
        const recoveringThread = threadId;
        const mcpConfig = JSON.stringify(expectedRuntimeMcpConfig());
        const assertRecoveryCurrent = () => {
          recoverySignal.throwIfAborted();
          assertCurrentHost('MCP recovery');
          nativeSubscriptionAccount?.assertCurrent();
          if (closed || threadId !== recoveringThread || JSON.stringify(expectedRuntimeMcpConfig()) !== mcpConfig) {
            throw new Error('Codex MCP recovery cancelled because the task configuration changed');
          }
        };
        try {
          assertRecoveryCurrent();
          let reports;
          try {
            reports = await awaitCodexRouteSelection(readExpectedMcpTools(expectedRuntimeMcpConfig()!, true), recoverySignal);
          } catch { assertRecoveryCurrent(); return; }
          assertRecoveryCurrent();
          await reportExpectedRuntimeMcpAvailability(reports, recoverySignal);
          assertRecoveryCurrent();
          if (![...reports.values()].some(report => report?.state === 'failed')) {
            const onlyOrcaNeedsRecheck = reports.has('cindy_orca') && !reports.get('cindy_orca')
              && [...reports].every(([name, report]) => name === 'cindy_orca' || (report && report.state !== 'pending'));
            if (onlyOrcaNeedsRecheck) mcpRecoveryNotBefore = orcaProbeNotBefore;
            return;
          }
          // Unloading a thread also stops native children/terminals. Leave those
          // intact, and unknown background state is busy, just as idle cleanup.
          if (await awaitCodexRouteSelection(handle.hasLiveBackgroundWork!().catch(() => true), recoverySignal)) return;
          assertRecoveryCurrent();
          mcpRecoveryAttempts++;
          mcpRecoveryNotBefore = Date.now() + 30_000 * mcpRecoveryAttempts;
          log.info('recovering failed Codex task MCP', {
            threadId, attempt: mcpRecoveryAttempts,
            servers: [...reports].filter(([, report]) => report?.state === 'failed').map(([name]) => name),
          });
          await withMcpDiscoveryContext(async () => {
            assertRecoveryCurrent();
            await ensureContextLimitForNextTurn(recoverySignal, true, false);
          });
          assertRecoveryCurrent();
          await reportExpectedRuntimeMcpAvailability(undefined, recoverySignal);
        } catch (error) {
          // Probe cancellation is proven pre-dispatch. Let Session retire its
          // reservation without an ambiguous provider-error drain. A cancelled
          // cold resume closes the handle and keeps its existing failure fence.
          if (!closed && recoverySignal.aborted) {
            throw new TurnDispatchRejectedError('Codex MCP recovery cancelled before acceptance');
          }
          throw error;
        } finally {
          if (mcpRecoveryAbort === abort) mcpRecoveryAbort = undefined;
        }
      })();
      mcpRecoveryPending = pending;
      const clearPending = () => { if (mcpRecoveryPending === pending) mcpRecoveryPending = null; };
      void pending.then(clearPending, clearPending);
      return pending;
    };

    // The host-level MCP probe can be green while a loaded thread still has an
    // older per-thread catalog. Codex ignores MCP config on a loaded-thread
    // resume; the release + cold resume above is required to add the server.
    const ensureSchedulerMcpForResumedThread = (): Promise<void> | null => {
      if (reviewMode || !threadMayHaveRollout) return null;
      const config = currentThreadWorkspaceConfig().config;
      if ((typeof config?.['mcp_servers.cindy_scheduler.url'] !== 'string' &&
          typeof config?.['mcp_servers.cindy_scheduler.command'] !== 'string') ||
        config?.['mcp_servers.cindy_scheduler.enabled'] === false) return null;

      const verifyAndRecover = async (): Promise<void> => {
        const hasScheduler = async (deadline: number): Promise<boolean> => {
          let cursor: string | null = null;
          const seenCursors = new Set<string>();
          do {
            if (cursor !== null) {
              if (seenCursors.has(cursor)) throw new Error('Codex MCP status pagination repeated a cursor');
              seenCursors.add(cursor);
            }
            if (seenCursors.size >= 5) throw new Error('Codex MCP status pagination exceeded five pages');
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) return false;
            const status: CodexMcpServerStatusListResponse = await host.request<CodexMcpServerStatusListResponse>(
              Method.McpServerStatusList,
              { cursor, limit: 100, detail: 'toolsAndAuthOnly', threadId, serverName: 'cindy_scheduler' },
              { timeoutMs: remainingMs },
            );
            const scheduler = status.data.find((server) => server.name === 'cindy_scheduler');
            if (scheduler && Object.hasOwn(scheduler.tools, 'list_tools') &&
              Object.hasOwn(scheduler.tools, 'call_tool')) return true;
            cursor = status.nextCursor;
          } while (cursor !== null);
          return false;
        };

        let available: boolean;
        try {
          available = await hasScheduler(Date.now() + 10_000);
        } catch (error) {
          // A failed diagnostic must not prevent unrelated work.
          log.warn('scheduler MCP verification failed', {
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        if (available) return;
        log.warn('expected scheduler MCP is missing from Codex thread; cold-resuming', { threadId });
        // The existing refresh path closes this handle if the cold resume cannot
        // be confirmed. Propagate that failure instead of sending on a stale one.
        // startSession checks the final helper catalog after scheduler recovery.
        // Defer this nested refresh's diagnostic to avoid duplicate durable rows.
        await ensureContextLimitForNextTurn(undefined, true, false);
        const startupDeadline = Date.now() + 10_000;
        while (!closed && Date.now() < startupDeadline) {
          try {
            available = await hasScheduler(startupDeadline);
          } catch (error) {
            log.warn('scheduler MCP verification after cold resume failed', {
              threadId,
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          if (available) return;
          const remainingMs = startupDeadline - Date.now();
          if (remainingMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100, remainingMs)));
          }
        }
        if (!available) {
          log.warn('scheduler MCP remains unavailable after Codex thread cold resume', { threadId });
        }
      };
      return verifyAndRecover();
    };

    // ── dispatchInteraction + pendingApprovals (Claude 同款 dismissAllPending 模式) ──
    //
    // 为什么需要 pendingApprovals Map: server 发来 ServerRequest, 我们 await
    // dispatchInteraction(...) 等用户点 PermissionPrompt。期间用户在另一处 UI
    // 切了 permissionMode → setPermissionMode 应该把所有挂起的请求按新 mode
    // 自动 resolve (allow/deny), 同时 emit interaction_dismissed 让 dialog 自动关。
    // 不维护 pending Map 的话, 切 mode 不影响挂起 dialog → UX bug。
    interface PendingEntry {
      resolve: (decision: ApprovalDecision, reason?: string) => void;
      kind: 'commandExecution' | 'fileChange' | 'mcpServerElicitation';
      settled: boolean;
      /** AI wait is cancellable, but mode changes are handled after review. */
      reviewing?: boolean;
      turnId: string | null;
      itemId?: string;
      /** Auto 审阅故障降级来的确认:系统收口不能当成用户点了拒绝。 */
      unavailableHandoff?: boolean;
      onSystemDenied?: (reason: string) => void;
    }
    const pendingApprovals = new Map<string, PendingEntry>();
    const seenGuardianReviewIds = new Set<string>();
    const userInputBroker = new CodexInteractionBroker<ToolRequestUserInputResponse>();
    const dynamicToolBroker = new CodexInteractionBroker<DynamicToolCallResponse>();
    const elicitationBroker = new CodexInteractionBroker<McpServerElicitationRequestResponse>();
    const cancelledElicitation = (): McpServerElicitationRequestResponse => ({ action: 'cancel', content: null, _meta: null });
    const activeToolContexts = new Map<string, ActiveToolContext>();
    const approvalDenials = new Map<string, { turnId: string; reason: string }>();
    const approvalDenialKey = (thread: string, turn: string, item: string) => JSON.stringify([thread, turn, item]);
    const completedActiveToolTurns = new Map<string, string | null | undefined>();
    // A single model turn can surface the same visible question through both
    // the native requestUserInput request and the dynamic-tool compatibility
    // path. Join an in-flight interaction, then replay its submitted answers
    // by question position so protocol-specific ids can still differ.
    const submittedUserInputByTurn = new Map<
      string,
      Map<string, UserInputAnswersByPosition>
    >();
    const pendingUserInputByTurn = new Map<
      string,
      Map<string, PendingUserInputInteraction>
    >();
    const pendingUserInputOwnerByRequestId = new Map<string, {
      turnId: string;
      fingerprint: string;
      pendingForTurn: Map<string, PendingUserInputInteraction>;
      pendingInteraction: PendingUserInputInteraction;
    }>();
    const liveAskUserByRequestId = new Map<string, LiveAskUserRequest>();
    const asyncQuestionItemsByTurn = new Map<string, Set<string>>();
    if (registeredRootCodexThreadId !== threadId) registerRootCodexMcpContext();
    let mcpElicitationSeq = 0;

    const codexSessionApprovalSuggestions = () =>
      this.createSessionPermissionUpdates({ type: 'codexSessionApproval' });

    const mapPermissionDecisionToApproval = (
      decision: Extract<InteractionDecision, { kind: 'permission' }>,
    ): ApprovalDecision => {
      if (decision.behavior === 'allow' && this.permissionDecisionRequestsSessionApproval(decision)) {
        return 'acceptForSession';
      }
      return mapBehaviorToApproval(decision.behavior);
    };

    function defaultInteractionDecision(req: InteractionRequest, reason: string): InteractionDecision {
      if (req.kind === 'ask_user_question') {
        // dismissed: 系统性取消(无 resolver / resolver 抛错)。空 answers 是用户 Skip，
        // 不能和系统兜底长得一样，否则 detach 后会误开 continuation。
        return { kind: 'ask_user_question', answers: {}, dismissed: true };
      }
      if (req.kind === 'plan_review') {
        // dismissed: 系统性 deny(无 resolver / resolver 抛错), reason 是系统代码,
        // 绝不能被 plan 修订循环当成用户反馈发起修订 turn。
        return { kind: 'plan_review', behavior: 'deny', reason, dismissed: true };
      }
      return { kind: 'permission', behavior: 'deny', reason };
    }

    async function dispatchInteraction(req: InteractionRequest): Promise<InteractionDecision> {
      if (!interactionResolver) {
        log.warn('dispatchInteraction without resolver — defaulting to deny', { kind: req.kind, requestId: req.requestId });
        return defaultInteractionDecision(req, 'no_interaction_resolver');
      }
      try {
        return await interactionResolver(req);
      } catch (e) {
        log.error('interactionResolver threw → deny', { kind: req.kind, message: (e as Error).message });
        return defaultInteractionDecision(req, 'interaction_resolver_error');
      }
    }

    async function withCodexGenerationPaused<T>(
      requestThreadId: string | null | undefined,
      turnId: string | null | undefined,
      pauseId: string,
      run: () => Promise<T>,
    ): Promise<T> {
      if (requestThreadId && requestThreadId !== threadId) {
        // Descendant requests are routed through the root session UI, but their
        // waits belong to the child turn. The root collab item already owns the
        // generation pause, so child ids must never reset the shared root timer.
        return run();
      }
      if (!turnId) {
        // Without a turn id the wait cannot be paired with a reliable resume
        // boundary. Keep the interaction usable, but fail closed for TPS.
        translatorRt.generationTimingReliable = false;
        return run();
      }
      pauseCodexGeneration(translatorRt, turnId, pauseId);
      try {
        return await run();
      } finally {
        // Covers user decisions, server-side resolution, cancellation and
        // resolver failures without leaking human wait into model duration.
        resumeCodexGeneration(translatorRt, turnId, pauseId);
      }
    }

    /**
     * 计划模式审批闭环 (对齐官方 TUI plan_implementation 流程, 全部代码驱动):
     * plan turn 结束 → 把捕获的 proposed plan 发给用户审批 (plan_review, 复用
     * Claude 同款 PlanViewerCard/PlanActionCard UI) →
     *   - 批准: 退出计划模式 (emit plan_mode_changed 让 host 回写持久化), 下一
     *     turn 经 collaborationMode default 复位, 并自动发起实施 turn
     *     ("Implement the plan.", 用户编辑过计划时附修订版全文);
     *   - 反馈: 保持计划模式, 把反馈作为下一 plan turn 的输入让模型修订计划
     *     (Claude 的 deny+reason 在同 turn 内回给模型; codex turn 已结束, 只能开新 turn);
     *   - 取消 / 无反馈的 deny (会话关闭 / 交互被 dismiss): 结束本轮循环, 下一条
     *     消息回到常规模式(想再规划需重新勾选), 不发起任何新 turn。
     */
    async function runPlanReviewFlow(
      plan: string,
      turnId: string,
      inheritedCapabilitySelectionText: string,
    ): Promise<void> {
      planReviewSeq += 1;
      const requestId = `codex-plan-review:${turnId}:${planReviewSeq}`;
      const continuationClaim = retainInteractionContinuation(turnId, requestId);
      // 计划审批期间用户可能继续发消息(currentAutoReviewIntent 会被覆盖):实施/修订 turn 的审查
      // 意图必须锚在**发起计划时**的原始请求上(codex 报)。
      const planRequestAutoReviewIntent = currentAutoReviewIntent;
      const planFollowUpSendOptions = (
        additionalSelectionText = '',
        autoReviewIntent?: AutoReviewUserIntent,
      ): CodexInternalSendOptions => ({
        ...(activeTurnPermissionPolicy
          ? { turnPermissionPolicy: activeTurnPermissionPolicy }
          : {}),
        [CODEX_INHERITED_CAPABILITY_SELECTION]: [
          inheritedCapabilitySelectionText,
          additionalSelectionText,
        ]
          .filter(Boolean)
          .join('\n'),
        ...(autoReviewIntent ? { [CODEX_AUTO_REVIEW_INTENT]: autoReviewIntent } : {}),
        [CODEX_INTERNAL_CONTINUATION]: true,
      });
      const emitPlanFollowUpStartFailure = (kind: 'implementation' | 'revision', error: unknown): void => {
        log.warn(`plan ${kind} turn failed to start`, { error: String(error) });
        // If handle.send throws before it can emit its own terminal event (for
        // example a stale-host assertion before turn/start), main still needs a
        // terminal signal to release the resolved plan_review busy boundary and
        // re-check queued composer messages.
        eventQueue.push({
          type: 'error',
          data: { message: `plan ${kind} turn failed to start: ${String(error)}`, isTerminal: true },
          source: 'codex',
        });
        eventQueue.push({
          type: 'status',
          data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
          source: 'codex',
        });
      };
      log.debug('plan review ▶ dispatch', { turnId, planChars: plan.length });
      const decision = await dispatchInteraction({ kind: 'plan_review', requestId, plan });
      if (closed || continuationClaim.settled) return;
      if (decision.kind !== 'plan_review') {
        log.warn('plan review got mismatched decision', { decKind: decision.kind });
        finishInteractionWithoutFollowUp(requestId);
        return;
      }
      if (decision.behavior === 'allow') {
        planCycleActive = false;
        // 兜底: 审阅期间用户又重新勾选了计划模式 → 尊重批准语义, 一并消耗掉。
        if (mutablePlanMode) {
          mutablePlanMode = false;
          eventQueue.push({ type: 'plan_mode_changed', data: { enabled: false }, source: 'codex' });
        }
        const edited = decision.editedPlan?.trim();
        const message = edited && edited !== plan.trim()
          ? `${PLAN_IMPLEMENTATION_MESSAGE} Follow this revised plan:\n\n${edited}`
          : PLAN_IMPLEMENTATION_MESSAGE;
        const finalPlan = edited && edited !== plan.trim() ? edited : plan;
        const implementationAutoReviewIntent = composeAutoReviewIntentWithApprovedPlan(
          planRequestAutoReviewIntent,
          finalPlan,
        );
        const addedCapabilitySelection = capabilitySelectionAddedByPlanEdit(
          capabilityRoutingPolicy,
          'codex',
          plan,
          decision.editedPlan,
        );
        log.debug('plan review ◀ approved — starting implementation turn', { turnId, edited: Boolean(edited && edited !== plan.trim()) });
        try {
          if (await waitForYieldContinuationIdle()) return;
          if (closed) return;
          await sendInteractionContinuation(requestId,
            { type: 'user', content: message },
            planFollowUpSendOptions(
              addedCapabilitySelection,
              implementationAutoReviewIntent,
            ),
            'plan implementation turn failed to start',
          );
        } catch (e) {
          emitPlanFollowUpStartFailure('implementation', e);
        }
        return;
      }
      const feedback = decision.reason?.trim();
      // 系统性 dismissal(abort/close/mode 切换等自动 deny)或无反馈 → 结束本轮循环,
      // 绝不把系统 reason 当用户反馈发修订 turn。
      if (decision.dismissed || !feedback || SYSTEM_PLAN_REVIEW_DISMISSAL_REASONS.has(feedback)) {
        // 一次性语义: 取消/系统 dismissal 同样结束本轮循环 —— 下一条消息回到常规模式,
        // 想再规划需重新勾选。
        planCycleActive = false;
        log.debug('plan review ◀ dismissed — plan cycle ends', {
          turnId,
          dismissed: decision.dismissed === true,
          reason: decision.reason ?? null,
        });
        finishInteractionWithoutFollowUp(requestId);
        return;
      }
      log.debug('plan review ◀ revision requested — starting plan revision turn', { turnId });
      try {
        if (await waitForYieldContinuationIdle()) return;
        if (closed) return;
        await sendInteractionContinuation(requestId,
          { type: 'user', content: feedback },
          // Keep the original request and genuine rejection restrictions together;
          // internal continuation text must not replace either part of authority.
          planFollowUpSendOptions(feedback, appendAutoReviewUserIntent(planRequestAutoReviewIntent, feedback)),
          'plan revision turn failed to start',
        );
      } catch (e) {
        planCycleActive = false;
        proposedPlanText = null;
        emitPlanFollowUpStartFailure('revision', e);
      }
    }

    /**
     * 用 Promise.race 把"用户点按钮"和"外部 dismissAllPending 强制 resolve"两条路统一成
     * 一个 Promise<ApprovalDecision>。dispatchInteraction 完成时若 entry 还没 settled
     * 就走用户决策; settled=true 说明 dismissAllPending 已经替它做了决定, 用户后续点了也吞掉。
     */
    async function awaitApprovalDecision(
      requestThreadId: string | null | undefined,
      turnId: string | null,
      requestId: string,
      kind: 'commandExecution' | 'fileChange' | 'mcpServerElicitation',
      req: InteractionRequest,
      opts?: {
        forcePrompt?: boolean;
        autoReviewAction?: ReviewableAction;
        hostAutoApprove?: boolean;
        itemId?: string;
      },
    ): Promise<{ decision: ApprovalDecision; reason?: string }> {
      // Stock Codex approval responses cannot carry reasons. Native exec/patch
      // receive same-turn feedback below; Host-owned tools return the reason directly.
      const timingPauseId = `approval:${kind}:${requestId}`;
      let denialReason = formatPermissionDenial('system', 'Approval was cancelled or became stale.');
      const decision = await withCodexGenerationPaused<ApprovalDecision>(requestThreadId, turnId, timingPauseId, async () => {
        // Native Codex currently flattens MCP declines to "user rejected" and
        // discards response content/_meta on that path (codex-rs
        // core/src/mcp_tool_call.rs: ElicitationAction::Decline =>
        // ReviewDecision::denied("user rejected MCP tool call")). The model
        // facing text is owned by the app-server, so the real cause can only be
        // preserved in Cindy's diagnostic/UI channel; this notice is NOT model
        // context. Keep it truthful: it must never claim a user rejection that
        // did not happen, and it must say why the call never reached the user.
        const reportMcpDenial = (
          source: 'auto-review' | 'system' | 'user',
          reason?: string,
          visible = true,
          policyCause?: string,
        ) => {
          if (kind !== 'mcpServerElicitation') return;
          const timedOut = source === 'system' && isPermissionConfirmationTimeoutReason(reason);
          const code = source === 'auto-review' ? 'MCP_APPROVAL_AUTO_BLOCKED'
            : timedOut ? 'MCP_APPROVAL_CONFIRMATION_TIMEOUT' : 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE';
          // IDs and a closed set of causes only: no arguments, credentials, or
          // free-text reviewer output may enter the diagnostic log. Cindy's own
          // policy reasons are fixed copy without user data and may be carried.
          log.info('MCP approval denied', {
            threadId: requestThreadId, turnId, requestId, itemId: opts?.itemId,
            source, cause: source === 'user' ? 'user-denied' : code,
            ...(policyCause ? { causeDetail: policyCause } : {}),
          });
          if (source === 'user' || !visible) return;
          const text = source === 'auto-review'
            ? 'Automatic approval review blocked this tool call. No user rejection was received.'
            : timedOut
              ? 'The permission request timed out without a confirmed decision. This does not establish whether the user clicked a button.'
              : 'The permission confirmation could not be completed. No user rejection was received.';
          emitAutoReviewRuntimeNotice(`[${code}] ${text}${policyCause ? ` ${policyCause}` : ''}`);
        };
        /**
         * Cindy 自己的确定性判定原因（动作文本超限、证据不足、授权范围变化）。
         * 这些是固定文案，不含用户数据，可以原样进诊断/UI 通道；审阅模型的自由
         * 文本可能含参数、路径、片段，一律不进（policyReason 缺省即视为模型文本）。
         */
        const policyReason = (decision: AutoReviewDecision): string | undefined =>
          decision.policyReason === true ? decision.reason : undefined;
        const turnPolicyForcePrompt = req.kind === 'permission'
          && forceTurnConfirmation(req.toolName, req.input);
        let forcePrompt = opts?.forcePrompt === true || turnPolicyForcePrompt;
        let unavailableHandoff = false;
        let approvalRequest = req;
        // Full access 的普通审批不应打断用户。Auto 在已验证路由上由 app-server
        // auto_review 负责；fallback 路由则由 user reviewer 把越界请求发回客户端，
        // 再由 Cindy reviewer 静默裁决。
        // MCP 的逐次审批标记不能覆盖用户选择的 Full access。
        // 用户运行中选择 Full access 后，本轮 IM 策略同样跟随当前权限。
        if (
          mutablePermissionMode === 'bypassPermissions' &&
          !turnPolicyForcePrompt
        ) {
          return Promise.resolve('accept');
        }
        // Every Auto approval callback uses the shared reviewer, including
        // policy turns and MCP actions. Static green decisions stay local;
        // AI allow/block are silent and ask uses the existing interaction path.
        const reviewPermissionMode = mutablePermissionMode;
        if (
          (reviewPermissionMode === 'auto' || (opts?.hostAutoApprove === true && !forcePrompt)) &&
          req.kind === 'permission'
        ) {
          const reviewThreadId = threadId;
          const reviewTurnGeneration = turnStartGeneration;
          const descendant = Boolean(requestThreadId && requestThreadId !== threadId);
          const reviewEntry: PendingEntry = {
            kind, turnId, settled: false, reviewing: true,
            resolve: (_decision, reason) => {
              if (reason) denialReason = formatPermissionDenial('system', reason);
              reviewEntry.settled = true;
            },
            ...(opts?.itemId ? { itemId: opts.itemId } : {}),
          };
          pendingApprovals.set(requestId, reviewEntry);
          let decision: AutoReviewDecision;
          try {
            decision = await reviewAutoAction(
              // Explicit `other` evidence already requires AI review (or a
              // missing-evidence denial); a channel policy must not replace it
              // with display text that conceals the absent execution arguments.
              !opts?.autoReviewAction || (forcePrompt && opts.autoReviewAction.kind !== 'other')
                ? toolAutoReviewAction(req.toolName, req.input, req.description)
                : opts.autoReviewAction,
              opts?.hostAutoApprove === true && !forcePrompt,
              reviewPermissionMode !== 'auto',
              // A subagent's call must not borrow the main agent's explanation.
              descendant,
            );
          } finally {
            if (pendingApprovals.get(requestId) === reviewEntry) pendingApprovals.delete(requestId);
          }
          // Cancellation wins over every verdict and mode switch. Root and
          // descendant turns have separate terminal owners; a normal root
          // completion must not cancel a still-running background child.
          if (
            reviewEntry.settled || closed || !isCurrentHost() || threadId !== reviewThreadId
            || (descendant
              ? Boolean(turnId && terminalDescendantTurnIds.has(turnId))
              : (turnStartGeneration !== reviewTurnGeneration && (!turnId || currentTurnId !== turnId)) || Boolean(turnId && (
                completedTurnIds.has(turnId) || terminalErroredTurnIds.has(turnId)
                || turnInterruptOrigins.get(turnId)?.source === 'user-stop'
              )))
          ) return 'decline';
          // 热切换收口:reviewAutoAction 是 async,期间 setPermissionMode 可能收紧(Auto→Ask)或
          // 放宽(→Full)。按**最新**档位决策,否则旧 auto 档 allow 会绕过用户刚要求的确认
          // (codex review P1;与已修复的 Pi / Claude 线程同口径)。cast 破 TS 收窄:TS 不建模
          // await 期间经 setPermissionMode 的重赋值,仍视此处为 'auto';运行期确实可能已变。
          const modeAfterReview = mutablePermissionMode as PermissionMode;
          if (modeAfterReview === 'bypassPermissions') {
            return 'accept';
          }
          if (modeAfterReview !== reviewPermissionMode) {
            forcePrompt = true;
          } else if (decision.verdict === 'allow') {
            return 'accept';
          } else if (reviewPermissionMode === 'auto' && decision.verdict === 'block') {
            denialReason = formatPermissionDenial('auto', decision.reason);
            // Keep the denial, but distinguish it from a user decision in Cindy.
            // Carry Cindy's own reason (oversized action text, missing evidence)
            // so the banner says why the call never reached the user. Model
            // free text stays out of the diagnostic channel.
            reportMcpDenial('auto-review', undefined, true, policyReason(decision));
            return 'decline';
          } else {
            // AI ask decisions reach the user and cannot be remembered.
            // 审阅器故障降级来的 ask 提示一次,让用户知道为何突然开始被问。
            // 用户点「允许」只批准当前这一次,不再重新跑审阅器。
            if (decision.unavailable) {
              autoReviewUnavailableNotice.notify(decision);
              unavailableHandoff = true;
            }
            if (approvalRequest.kind === 'permission') {
              approvalRequest = annotatePermissionRequestForAutoReview(approvalRequest, decision);
            }
            forcePrompt = true;
          }
        }
        const routedRequest =
          forcePrompt && approvalRequest.kind === 'permission'
            ? { ...approvalRequest, suggestions: undefined }
            : approvalRequest;
        return await new Promise<ApprovalDecision>((resolve) => {
          const entry: PendingEntry = {
            resolve: (decision, reason) => {
              if (reason) denialReason = formatPermissionDenial('system', reason);
              resolve(decision);
            },
            kind,
            settled: false,
            turnId,
            ...(opts?.itemId ? { itemId: opts.itemId } : {}),
            ...(unavailableHandoff ? { unavailableHandoff: true } : {}),
            onSystemDenied: (reason) => reportMcpDenial('system', reason, false),
          };
          pendingApprovals.set(requestId, entry);
          const finalize = (d: ApprovalDecision) => {
            if (entry.settled) return;
            entry.settled = true;
            pendingApprovals.delete(requestId);
            // A stale/custom UI may still return a session grant. Forced policy
            // confirmation applies to this call only and must never persist.
            resolve(forcePrompt && d === 'acceptForSession' ? 'accept' : d);
          };
          dispatchInteraction(routedRequest)
            .then((decision) => {
              if (entry.settled) return;
              if (decision.kind !== 'permission') {
                log.warn('unexpected non-permission decision → decline', { kind: decision.kind });
                reportMcpDenial('system');
                if (unavailableHandoff && kind !== 'mcpServerElicitation') autoReviewConfirmUndeliveredNotice.notify();
                denialReason = formatPermissionDenial('system', 'Approval returned an unexpected response.');
                finalize('decline');
                return;
              }
              if (decision.behavior === 'deny') {
                reportMcpDenial(isSystemPermissionDenialReason(decision.reason) ? 'system' : 'user', decision.reason);
              }
              if (
                unavailableHandoff
                && kind !== 'mcpServerElicitation'
                && decision.behavior === 'deny'
                && isSystemPermissionDenialReason(decision.reason)
              ) {
                autoReviewConfirmUndeliveredNotice.notify();
              }
              if (decision.behavior === 'deny') {
                denialReason = formatPermissionDenial(isSystemPermissionDenialReason(decision.reason) ? 'system' : 'user', decision.reason);
              }
              finalize(mapPermissionDecisionToApproval(decision));
            })
            .catch((e) => {
              if (entry.settled) return;
              log.error('dispatchInteraction threw → decline', { requestId, message: (e as Error).message });
              reportMcpDenial('system');
              if (unavailableHandoff && kind !== 'mcpServerElicitation') autoReviewConfirmUndeliveredNotice.notify();
              denialReason = formatPermissionDenial('system', 'Approval could not be completed.');
              finalize('decline');
            });
        });
      });
      if (decision === 'decline' && kind !== 'mcpServerElicitation' && requestThreadId && turnId && opts?.itemId) {
        const live = !closed && isCurrentHost()
          && (requestThreadId === threadId
            ? isTurnInFlight && currentTurnId === turnId
              && !completedTurnIds.has(turnId) && !terminalErroredTurnIds.has(turnId)
              && turnInterruptOrigins.get(turnId)?.source !== 'user-stop'
            : !terminalDescendantTurnIds.has(turnId));
        if (live) {
          approvalDenials.set(approvalDenialKey(requestThreadId, turnId, opts.itemId), { turnId, reason: denialReason });
          try {
            await withCodexGenerationPaused(requestThreadId, turnId, `${timingPauseId}:feedback`, () =>
              sendCodexApprovalFeedback(
                (method, params, options) => host.request(method, params, options),
                { threadId: requestThreadId, turnId, itemId: opts.itemId!, reason: denialReason },
              ),
            );
          } catch {
            // Content-bearing RPC: a timeout is uncertain delivery, never retry
            // or start a follow-up turn. The action remains denied either way.
            log.warn('Codex approval feedback was not acknowledged', { turnId, itemId: opts.itemId });
            if (!closed && isCurrentHost() && currentTurnId === turnId) {
              emitAutoReviewRuntimeNotice(`Cindy could not confirm delivery of the permission feedback to Codex. ${denialReason}`);
            }
          }
        }
      }
      return { decision, ...(decision === 'decline' ? { reason: denialReason } : {}) };
    }

    /**
     * 强制 resolve 所有挂起的 approval, emit interaction_dismissed 让 UI 关 dialog。
     * 调用场景: setPermissionMode 切换 / close session。
     *   - resolveAs='allow' (mode 切到 bypass): decision='accept'
     *   - resolveAs='deny'  (mode 切到 ask/auto 或 close): decision='decline'
     */
    function dismissAllPending(reason: string, resolveAs: 'allow' | 'deny', preserveReviewing = false): void {
      if (pendingApprovals.size === 0) return;
      const entries = Array.from(pendingApprovals.entries());
      for (const [requestId, entry] of entries) {
        if (entry.settled || (preserveReviewing && entry.reviewing)) continue;
        entry.settled = true;
        pendingApprovals.delete(requestId);
        if (resolveAs === 'deny') entry.onSystemDenied?.(reason);
        if (resolveAs === 'deny' && entry.unavailableHandoff && entry.kind !== 'mcpServerElicitation') {
          autoReviewConfirmUndeliveredNotice.notify();
        }
        entry.resolve(resolveAs === 'allow' ? 'accept' : 'decline', reason);
        eventQueue.push({
          type: 'interaction_dismissed',
          data: { requestId, reason, resolvedAs: resolveAs },
          source: 'codex',
        });
      }
    }

    const cancelledDynamicToolResponse = (reason: string): DynamicToolCallResponse => ({
      contentItems: [{ type: 'inputText', text: `Request cancelled: ${reason}` }],
      success: false,
    });

    function dismissLiveAskUser(requestId: string, reason: string): void {
      liveAskUserByRequestId.delete(requestId);
      forgetPendingUserInputRequest(requestId);
      eventQueue.push({
        type: 'interaction_dismissed',
        data: { requestId, reason, resolvedAs: 'deny' },
        source: 'codex',
      });
    }

    function dismissPendingUserInput(
      reason: string,
      predicate: (meta: { threadId?: string; turnId?: string | null }) => boolean,
    ): void {
      const dismissed = new Set<string>();
      for (const meta of elicitationBroker.cancelWhere(predicate, cancelledElicitation())) {
        dismissLiveAskUser(serverInteractionId(meta.requestId), reason);
      }
      const cancelledUserInput = userInputBroker.cancelWhere(
        predicate,
        { answers: {} },
      );
      const cancelledDynamicTools = dynamicToolBroker.cancelWhere(
        predicate,
        cancelledDynamicToolResponse(reason),
      );
      for (const meta of [...cancelledUserInput, ...cancelledDynamicTools]) {
        const requestId = serverInteractionId(meta.requestId);
        if (dismissed.has(requestId)) continue;
        dismissed.add(requestId);
        dismissLiveAskUser(requestId, reason);
      }
      for (const [requestId, live] of liveAskUserByRequestId) {
        if (!predicate({ threadId, turnId: live.turnId })) continue;
        if (dismissed.has(requestId)) continue;
        dismissed.add(requestId);
        dismissLiveAskUser(requestId, reason);
      }
    }

    function dismissPendingUserInputForTurn(turnId: string, reason: string): void {
      dismissPendingUserInput(reason, (meta) => meta.turnId === turnId);
    }

    function detachPendingAskUserForSuccessfulTurn(turnId: string): void {
      for (const meta of elicitationBroker.cancelWhere((meta) => meta.turnId === turnId, cancelledElicitation())) {
        dismissLiveAskUser(serverInteractionId(meta.requestId), 'turn_completed');
      }
      const cancelledUserInput = userInputBroker.cancelWhere(
        (meta) => meta.turnId === turnId,
        { answers: {} },
      );
      const cancelledDynamicTools = dynamicToolBroker.cancelWhere(
        (meta) => meta.turnId === turnId,
        cancelledDynamicToolResponse('turn_completed'),
      );
      // Only synchronous RPCs belong to this provider continuation. Async items are Session-owned.
      const lives = [...liveAskUserByRequestId.values()].filter((live) => live.turnId === turnId);
      const latest = lives.at(-1);
      const keep = latest ?? null;
      if (keep) {
        keep.detached = true;
        retainInteractionContinuation(turnId, keep.requestId);
      }
      const keepUiRequestIds = new Set(keep ? [keep.requestId] : []);
      const dismissed = new Set<string>();
      const dismiss = (requestId: string, reason: string): void => {
        if (keepUiRequestIds.has(requestId) || dismissed.has(requestId)) return;
        dismissed.add(requestId);
        dismissLiveAskUser(requestId, reason);
      };
      for (const live of lives) {
        if (keep && live.requestId === keep.requestId) continue;
        dismiss(live.requestId, 'superseded');
      }
      for (const meta of [...cancelledUserInput, ...cancelledDynamicTools]) {
        dismiss(serverInteractionId(meta.requestId), 'turn_completed');
      }
    }

    const emitAskUserContinuationStartFailure = (error: unknown): void => {
      log.warn('ask_user continuation turn failed to start', { error: String(error) });
      eventQueue.push({
        type: 'error',
        data: {
          message: `ask_user continuation turn failed to start: ${String(error)}`,
          isTerminal: true,
        },
        source: 'codex',
      });
      eventQueue.push({
        type: 'status',
        data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
        source: 'codex',
      });
    };

    async function startAskUserContinuation(
      live: LiveAskUserRequest,
      answers: Record<string, string>,
      autoReviewIntent?: AutoReviewUserIntent,
    ): Promise<void> {
      if (closed) return;
      if (await waitForYieldContinuationIdle()) return;
      if (closed) return;
      const message = formatAskUserContinuationMessage(live.questions, answers);
      const sendOptions: CodexInternalSendOptions = {
        ...(live.permissionPolicy ? { turnPermissionPolicy: live.permissionPolicy } : {}),
        ...(live.capabilitySelectionText
          ? { [CODEX_INHERITED_CAPABILITY_SELECTION]: live.capabilitySelectionText }
          : {}),
        ...(autoReviewIntent ? { [CODEX_AUTO_REVIEW_INTENT]: autoReviewIntent } : {}),
        [CODEX_INTERNAL_CONTINUATION]: true,
      };
      try {
        await sendInteractionContinuation(live.requestId, { type: 'user', content: message }, sendOptions,
          'ask_user continuation turn failed to start', null);
      } catch (error) {
        emitAskUserContinuationStartFailure(error);
      }
    }

    function dismissAllPendingUserInput(reason: string): void {
      dismissPendingUserInput(reason, (meta) => meta.threadId === threadId);
    }

    /**
     * 权限收紧 (auto/bypass → ask) 的 fail-safe 中断: Auto 的 auto_review / Full access
     * turn 都是无人值守策略,切换到 Ask 时必须中断当前 turn,
     * 本地 awaitApprovalDecision 无从拦截 —— 中断该 turn 是唯一能立即兑现
     * 「从现在起要问我」的机制。语义与用户手动 stop 一致 (interrupted 不算失败)。
     *
     * 两个触发点共用:
     *   - setPermissionMode: turn id 已知 (currentTurnId) 时立即中断;
     *   - turn/start 在飞 (isTurnStartPending, id 未回) 时置 pendingTightenInterrupt,
     *     由 handleTurnStartResp / turnStarted 通知在拿到 id 的瞬间补中断 ——
     *     那次 turn/start 已携带旧的宽松策略发出,不补会继续无人值守跑到结束。
     */
    let pendingTightenInterrupt = false;
    // Writable-root revocation is independent from permissionMode tightening.
    // Ask turns can still hold a thread-local profile that grants the removed
    // root, so setPermissionMode's unattended-turn filters must not clear this.
    let pendingWritableRootRevocationInterrupt = false;
    /**
     * 最近一次 send 的 turn 是否以无人值守策略发射 (覆盖在飞与运行中两个阶段)。
     * auto_review / never / Auto policy turn 在收紧时需要中断;普通 user reviewer
     * 发射的 turn 审批请求照常流经本地、收紧即时生效,即使期间 UI 短暂切过
     * 宽松档也不得误杀。
     */
    let turnLaunchedUnattended = false;
    /**
     * turn/start RPC 响应回来之前就已收到终态 (turnCompleted) 的 turn 墓碑。
     * 收紧补中断是 fire-and-forget: turnStarted 通知先到 → 立即中断 → server 的
     * turnCompleted(interrupted) 可能仍抢在 RPC 响应之前到达; handleTurnStartResp
     * 若无此墓碑会把已终结的 turn 重新置为运行中, 会话永远卡在 running
     * (review #969 第四轮 Codex P2)。send 入口清空 (每个 send 周期独立)。
     */
    const turnsCompletedBeforeStartResp = new Set<string>();
    /**
     * @param opts.suppressFailureEvent 终失败时不推 'permission-tighten-interrupt-failed'
     *        非终态 error。给 provider failure cleanup 用:调用方负责推终态 error,
     *        再补一条"收紧权限时没能停下任务"既词不达意也是重复打扰;它对失败的处置
     *        是直接作废 host(见 interruptTurnForProviderFailure)。
     * @returns true = app-server 确认收到中断;false = 两次 ack 都超时/报错(daemon
     *          对我们哑火)。调用方据此决定要不要升级处置;忽略返回值即维持原行为。
     */
    async function interruptTurnForPermissionTighten(
      turnId: string,
      opts?: { suppressFailureEvent?: boolean },
    ): Promise<boolean> {
      if (closed) return false;
      if (skipIfStaleHost('turn/interrupt')) return false;
      dismissPendingUserInputForTurn(turnId, 'turn_interrupted');
      // 每次尝试都设有界超时: app-server / 连接无响应时该 RPC 会永久悬挂, 没有
      // 超时就既不会走重试、也不会透出失败提示, 免审 turn 将无声继续跑
      // (review #969 第六轮 Greptile P1)。超时后迟到的 settle 结果静默吞掉。
      const requestInterruptWithTimeout = (): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`turn/interrupt did not acknowledge within ${TIGHTEN_INTERRUPT_ACK_TIMEOUT_MS}ms`));
          }, TIGHTEN_INTERRUPT_ACK_TIMEOUT_MS);
          host.request(Method.TurnInterrupt, { threadId, turnId }).then(
            () => {
              clearTimeout(timer);
              resolve();
            },
            (err) => {
              clearTimeout(timer);
              reject(err instanceof Error ? err : new Error(String(err)));
            },
          );
        });
      try {
        await requestInterruptWithTimeout();
        return true;
      } catch (e) {
        // 这次 RPC 是收紧 fail-safe 的唯一执行手段, 失败不能静默: 重试一次,
        // 仍失败则透出非终态 error —— UI 已按 ask 展示, 但免审 turn 还在跑,
        // 用户需要知情并可手动 stop (review #969 第五轮 Codex P2)。
        log.warn('turn/interrupt on permission tighten threw — retrying once', { error: String(e) });
        try {
          await requestInterruptWithTimeout();
          return true;
        } catch (retryErr) {
          log.error('turn/interrupt on permission tighten failed after retry', { error: String(retryErr) });
          if (opts?.suppressFailureEvent) return false;
          eventQueue.push({
            type: 'error',
            data: {
              // reason 是 renderer i18n 的稳定 key (ERROR_REASON_I18N_KEYS, 规则 18);
              // message 仅作非 renderer 消费方 (IM / orca) 的英文兜底。
              reason: 'permission-tighten-interrupt-failed',
              message:
                'Failed to stop the running task while tightening permissions; it may keep running without approval prompts until it finishes. Stop it manually if needed.',
              isTerminal: false,
            },
            source: 'codex',
          });
          return false;
        }
      }
    }

    // ── upstream-response-idle watchdog ────────────────────────────────────
    // 见 CODEX_UPSTREAM_IDLE_TIMEOUT_DEFAULT_MS。探针装在 eventQueue.push 上而不是
    // 逐个 handler 里:所有投递给上层的事件都必经这里,一处覆盖全部通道(item /
    // reasoning / status / error),不会因为漏改某个 handler 就让 watchdog 少收到
    // "还活着"的信号。这段刻意放在 interruptTurnForPermissionTighten 之后:它依赖
    // closed / isTurnInFlight / threadId / 中断实现,全部已在上文声明。
    const upstreamIdleTimeoutMs = parseCodexIdleTimeoutMs(process.env.XDT_CODEX_IDLE_TIMEOUT_MS);
    /** 未完成的工具类 item id;非空 = 球不在上游,watchdog 停表。 */
    const pendingToolItemIds = new Set<string>();
    let upstreamIdleTimer: ReturnType<typeof setTimeout> | null = null;
    let upstreamIdleLastEventType: string | null = null;
    let upstreamIdleLastEventAt = 0;
    /**
     * 当前 `Reconnecting... N/M` 序列的总 deadline。这个看门狗与 upstream-idle
     * 不同：它只在 Codex 明确上报有限重连时启动，后续 attempt 不延长同一轮总时限。
     */
    let reconnectStallTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectStallTurnId: string | null = null;
    let reconnectStallTurnGeneration = 0;
    let reconnectStallErrorStatus: number | undefined;
    let reconnectStallAttempt: ReconnectAttempt | null = null;
    let reconnectStallCapacitySignal: CodexUpstreamCapacitySignal | null = null;
    let upstreamCapacityIgnoredThrough = 0;
    let reconnectStallCapacityNoticeEmitted = false;
    let reconnectStallTimeoutBudgetMs = CODEX_RECONNECT_STALL_TIMEOUT_MS;
    let unsubscribeUpstreamCapacity: (() => void) | null = null;
    // Keep the reconnect status visible and the provider turn busy until the
    // bounded interrupt handshake settles; otherwise the Desktop
    // auto-resume backoff can admit a new turn while the old server turn is
    // still running (PR #1410).
    let reconnectStallCleanupTurnId: string | null = null;
    let reconnectStallDeferredTurnCompletion: TurnCompletedParams | null = null;
    /** 还需要清醒等待的重连额度；系统挂起的片段不扣除。 */
    let reconnectStallRemainingMs = 0;
    /** 当前重连计时分片的起始壁钟时刻，用于识别系统挂起。 */
    let reconnectStallSliceStartedAt = 0;
    /** 还需要"清醒地"静默多久才判上游哑火;按分片递减(见 armUpstreamIdleSlice)。 */
    let upstreamIdleRemainingMs = 0;
    /** 当前分片的起始壁钟时刻;片尾据此识别系统挂起。 */
    let upstreamIdleSliceStartedAt = 0;
    /** 主 turn 可见活动的单调代次；防止 stop 失败后的迟到恢复覆盖期间新装的 watchdog。 */
    let watchdogActivityVersion = 0;
    function captureWatchdogRemainingMs(
      timer: ReturnType<typeof setTimeout> | null,
      remainingMs: number,
      sliceStartedAt: number,
    ): number | null {
      if (!timer && remainingMs <= 0) return null;
      if (!timer || sliceStartedAt <= 0 || remainingMs <= 0) return Math.max(0, remainingMs);
      const slice = Math.min(remainingMs, CODEX_UPSTREAM_IDLE_SLICE_MS);
      const elapsed = Math.max(0, Date.now() - sliceStartedAt);
      // 与分片回调保持相同的 suspend 语义：超长壁钟间隔不计入“清醒等待”额度。
      if (elapsed > slice + CODEX_UPSTREAM_IDLE_SUSPEND_GAP_MS) return remainingMs;
      return Math.max(0, remainingMs - elapsed);
    }
    function clearUpstreamIdle(): void {
      if (upstreamIdleTimer) {
        clearTimeout(upstreamIdleTimer);
        upstreamIdleTimer = null;
      }
      upstreamIdleRemainingMs = 0;
      upstreamIdleSliceStartedAt = 0;
    }
    function clearReconnectStall(): void {
      if (reconnectStallTimer) {
        clearTimeout(reconnectStallTimer);
        reconnectStallTimer = null;
      }
      reconnectStallTurnId = null;
      reconnectStallTurnGeneration = 0;
      reconnectStallErrorStatus = undefined;
      reconnectStallAttempt = null;
      reconnectStallCapacitySignal = null;
      reconnectStallCapacityNoticeEmitted = false;
      reconnectStallTimeoutBudgetMs = CODEX_RECONNECT_STALL_TIMEOUT_MS;
      reconnectStallRemainingMs = 0;
      reconnectStallSliceStartedAt = 0;
    }

    function consumeObservedCapacityAfterRecovery(): void {
      if (reconnectStallCapacitySignal) {
        upstreamCapacityIgnoredThrough = Math.max(
          upstreamCapacityIgnoredThrough,
          reconnectStallCapacitySignal.observedAt,
        );
      }
    }
    /**
     * Adopt a root turn exactly once, regardless of whether the turn/start RPC
     * response or turn/started notification arrives first.
     *
     * The response is the authoritative ownership boundary, while the
     * notification is the generation-timing boundary. Adoption clears stale
     * timing immediately without starting the new clock, and keeps the other
     * per-turn resets from running twice when both signals arrive.
     */
    function activateRootTurn(turnId: string): void {
      const isNewTurn = currentTurnId !== turnId;
      currentTurnId = turnId;
      isTurnInFlight = true;
      bindYieldContinuationTurn(turnId);
      interactionContinuation?.turnIds.add(turnId);
      if (!isNewTurn) return;
      if (!hasActivatedRootTurn) {
        // Resume replays the previous run's usage window before this run starts.
        // Its history usage is useful, but its old capacity cannot override the
        // configuration accepted by the fresh native runtime.
        hasActivatedRootTurn = true;
        if (lastNativeContextWindowTurnId !== turnId) {
          lastNativeContextWindow = null;
          usageTracker.setContextWindow(0);
        }
      }

      resetCodexGenerationTiming(translatorRt, true);
      turnDiffSnapshots.clear();
      oversizedTurnDiffThreads.clear();
      translatorRt.samplingSegments.clear();
      proposedPlanText = null;
      translatorRt.lastAuthErrorKey = null;
      translatorRt.networkRetryNotice = null;
      turnRetryTracker.reset();
      turnStartGeneration += 1;
      if (reconnectStallTimer && reconnectStallTurnId === turnId) {
        reconnectStallTurnGeneration = turnStartGeneration;
      } else {
        clearReconnectStall();
      }
    }
    function clearReconnectStallCleanup(turnId?: string): void {
      if (turnId && reconnectStallCleanupTurnId !== turnId) return;
      reconnectStallCleanupTurnId = null;
      reconnectStallDeferredTurnCompletion = null;
    }
    function settleReconnectStallCleanup(
      turnId: string,
      fallback?: TurnCompletedParams,
    ): boolean {
      if (reconnectStallCleanupTurnId !== turnId) return false;
      const completion = reconnectStallDeferredTurnCompletion ?? fallback;
      if (!completion) return false;
      clearReconnectStallCleanup(turnId);
      if (!closed) handleTurnCompleted(completion);
      return true;
    }
    function armUpstreamIdle(): void {
      clearUpstreamIdle();
      if (upstreamIdleTimeoutMs <= 0) return;
      if (closed || !isTurnInFlight) return;
      // 工具执行 / 等审批 / yield cell 等待期间 ball 不在上游,不计 idle 配额。
      if (pendingToolItemIds.size > 0) return;
      upstreamIdleRemainingMs = upstreamIdleTimeoutMs;
      armUpstreamIdleSlice();
    }
    function restoreUpstreamIdle(remainingMs: number): void {
      if (upstreamIdleTimer || upstreamIdleRemainingMs > 0) return;
      if (upstreamIdleTimeoutMs <= 0 || closed || !isTurnInFlight) return;
      if (pendingToolItemIds.size > 0) return;
      upstreamIdleRemainingMs = Math.max(1, Math.min(remainingMs, upstreamIdleTimeoutMs));
      armUpstreamIdleSlice();
    }
    /**
     * 分片计时,片尾核对真实耗时。不能用一个 30 分钟的长定时器直接判定 —— Electron 被
     * 系统挂起(合盖睡眠)期间没有任何事件,定时器一旦在唤醒后到期就立刻开火,一次午休
     * 就能让看门狗中断一条完全健康的 turn(review #944 第十二轮 P1,与 Session 层的
     * armTurnStallSlice、claude-code 的 armUpstreamResponseIdleSlice、scheduler 的
     * absorbSuspendGap 同源)。
     */
    function armUpstreamIdleSlice(): void {
      const slice = Math.min(upstreamIdleRemainingMs, CODEX_UPSTREAM_IDLE_SLICE_MS);
      upstreamIdleSliceStartedAt = Date.now();
      upstreamIdleTimer = setTimeout(() => {
        upstreamIdleTimer = null;
        const elapsed = Date.now() - upstreamIdleSliceStartedAt;
        if (elapsed > slice + CODEX_UPSTREAM_IDLE_SUSPEND_GAP_MS) {
          log.info('upstream-idle watchdog skipped a suspended slice', {
            threadId,
            sliceMs: slice,
            elapsedMs: elapsed,
          });
          // 唤醒后状态可能已变(turn 结束 / 又有工具在跑),走完整重判。
          armUpstreamIdle();
          return;
        }
        upstreamIdleRemainingMs -= Math.max(0, elapsed);
        if (upstreamIdleRemainingMs > 0) {
          armUpstreamIdleSlice();
          return;
        }
        interruptTurnForProviderFailure();
      }, slice);
      (upstreamIdleTimer as unknown as { unref?: () => void }).unref?.();
    }
    /**
     * 退役这个已确诊无响应的共享 app-server。写成箭头函数:下面的看门狗是 function
     * 声明,拿不到实例 this。
     *
     * **只退役当初超时的那个 host 实例**:两次 interrupt ack 要等 20s,期间别的路径
     * (auth / 凭证重启等)完全可能已经把这个 key 下的 host 换成一个新的健康实例。
     * retireHostKey 只按 key 查删,不加这道闸就会把新 host 退役、连带终止它名下正在
     * 干活的会话(review #944 第九轮 P1)。isCurrentHost 同时校验实例身份与
     * hostGeneration,与 skipIfStaleHost 同款判据。
     */
    const retireUnresponsiveHost = async (
      reason: string,
      opts: { failIfActive?: boolean } = {},
    ): Promise<void> => {
      if (!isCurrentHost()) {
        log.warn('upstream-idle watchdog: host already replaced, skipping retire', {
          threadId,
          hostKey: currentHostKey,
        });
        return;
      }
      await this.retireHostKey(currentHostKey, reason, {
        failIfActive: opts.failIfActive ?? false,
        logPrefix: 'codex upstream-idle watchdog',
        ...(capturedHostWasRegistered ? { expectedHost: host } : {}),
        expectedGeneration: hostGeneration,
      });
    };
    /** turn 结束 / 中断时收表并清工具项(终态可能先于 item completed 到达)。 */
    function resetUpstreamIdleForTurnEnd(): void {
      clearUpstreamIdle();
      clearReconnectStall();
      pendingToolItemIds.clear();
    }
    /**
     * itemStarted / itemCompleted 上维护"球在谁手里"。type / id 缺失的 item 不追踪
     * (宁可少停表:watchdog 仍有 30min 缓冲,也不要因为一个没 id 的 item 永久停表)。
     */
    function noteToolItemLifecycle(item: unknown, phase: 'started' | 'completed'): void {
      const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
      if (!rec) return;
      const type = typeof rec.type === 'string' ? rec.type : null;
      const id = typeof rec.id === 'string' ? rec.id : null;
      if (!type || !id || !CODEX_TOOL_ITEM_TYPES.has(type)) return;
      if (phase === 'started') pendingToolItemIds.add(id);
      else pendingToolItemIds.delete(id);
      // 停/起表边界变了,立即重算(最后一个工具收工 → 球回上游,开始计时)。
      armUpstreamIdle();
    }

    function isReconnectStallCurrent(): boolean {
      const pendingTurnStart =
        !isTurnInFlight &&
        isTurnStartPending &&
        currentTurnId === null &&
        reconnectStallTurnId !== null;
      return (
        !closed &&
        turnStartGeneration === reconnectStallTurnGeneration &&
        ((isTurnInFlight && currentTurnId === reconnectStallTurnId) || pendingTurnStart)
      );
    }

    function armReconnectStallSlice(): void {
      if (!isReconnectStallCurrent() || reconnectStallRemainingMs <= 0) {
        clearReconnectStall();
        return;
      }
      const slice = Math.min(reconnectStallRemainingMs, CODEX_UPSTREAM_IDLE_SLICE_MS);
      reconnectStallSliceStartedAt = Date.now();
      reconnectStallTimer = setTimeout(() => {
        reconnectStallTimer = null;
        const elapsed = Date.now() - reconnectStallSliceStartedAt;
        if (elapsed > slice + CODEX_UPSTREAM_IDLE_SUSPEND_GAP_MS) {
          log.info('codex reconnect watchdog skipped a suspended slice', {
            threadId,
            sliceMs: slice,
            elapsedMs: elapsed,
          });
          // 系统挂起的时间不计入总 deadline；只重开当前分片，不能重新装满 120s。
          armReconnectStallSlice();
          return;
        }
        reconnectStallRemainingMs -= Math.max(0, elapsed);
        if (reconnectStallRemainingMs > 0) {
          armReconnectStallSlice();
          return;
        }
        if (!isReconnectStallCurrent()) {
          clearReconnectStall();
          return;
        }
        const stalledThreadId = threadId;
        const stalledTurnGeneration = reconnectStallTurnGeneration;
        const allowPendingTurnStart = !isTurnInFlight;
        const activeCapacity = reconnectStallCapacitySignal;
        if (activeCapacity) {
          const capacityTimeoutMs = reconnectStallTimeoutBudgetMs;
          if (
            !isReconnectStallCurrent() ||
            threadId !== stalledThreadId ||
            reconnectStallTurnGeneration !== stalledTurnGeneration
          ) return;
          interruptTurnForProviderFailure({
            reason: UPSTREAM_OVERLOAD_REASON,
            codexErrorInfo: 'serverOverloaded',
            timeoutMs: capacityTimeoutMs,
            ignorePendingTools: true,
            allowPendingTurnStart,
            logLabel: 'codex capacity retry watchdog tripped — interrupting stalled turn',
            message: CODEX_CAPACITY_ERROR_MESSAGE,
            errorStatus: activeCapacity.status ?? reconnectStallErrorStatus,
          });
          return;
        }
        const attemptDetail = reconnectStallAttempt
          ? ` Last reconnect attempt: ${reconnectStallAttempt.attempt}/${reconnectStallAttempt.maxAttempts}.`
          : '';
        const stalledMessage =
          `The model connection has been retrying for ${Math.round(CODEX_RECONNECT_STALL_TIMEOUT_MS / 1000)}s ` +
          `without making progress. The turn was interrupted automatically.${attemptDetail} ` +
          `Pending tool calls at interruption: ${pendingToolItemIds.size}.` +
          (pendingToolItemIds.size > 0 ? ' There were unconfirmed tool results when the connection stalled.' : '');
        const emitStalled = (reason: string, message: string): void => {
          if (
            !isReconnectStallCurrent() ||
            threadId !== stalledThreadId ||
            reconnectStallTurnGeneration !== stalledTurnGeneration
          ) return;
          interruptTurnForProviderFailure({
            reason,
            timeoutMs: CODEX_RECONNECT_STALL_TIMEOUT_MS,
            ignorePendingTools: true,
            allowPendingTurnStart,
            logLabel: 'codex reconnect watchdog tripped — interrupting stalled turn',
            message: reconnectStallErrorStatus === undefined
              ? message : `${message} (HTTP ${reconnectStallErrorStatus})`,
            errorStatus: reconnectStallErrorStatus,
          });
        };
        // History size does not establish why the connection stalled.
        emitStalled('codex_reconnect_stalled', stalledMessage);
      }, slice);
      (reconnectStallTimer as unknown as { unref?: () => void }).unref?.();
    }

    function capacityStallTimeoutFor(signal: CodexUpstreamCapacitySignal): number {
      return signal.retryAfterMs !== undefined && signal.retryAfterMs > CODEX_RECONNECT_STALL_TIMEOUT_MS
        ? CODEX_CAPACITY_LONG_BACKOFF_GRACE_MS
        : CODEX_CAPACITY_STALL_TIMEOUT_MS;
    }

    function armReconnectStall(
      turnId = currentTurnId,
      timeoutMs = CODEX_RECONNECT_STALL_TIMEOUT_MS,
    ): void {
      if (
        closed ||
        reconnectStallCleanupTurnId !== null ||
        (!isTurnInFlight && !isTurnStartPending) ||
        !turnId ||
        compactingTurnIds.has(turnId)
      ) return;
      if (reconnectStallTimer || reconnectStallRemainingMs > 0) {
        // 同一 turn 的后续 `2/5`、`3/5` 只更新 UI，不延长既定 deadline；但从普通 120s
        // 重连收紧到容量过载（30s 或长退避快速失败）时允许缩短剩余等待时间。
        if (timeoutMs >= reconnectStallTimeoutBudgetMs) return;
        const liveRemaining =
          captureWatchdogRemainingMs(
            reconnectStallTimer,
            reconnectStallRemainingMs,
            reconnectStallSliceStartedAt,
          ) ?? reconnectStallRemainingMs;
        if (reconnectStallTimer) {
          clearTimeout(reconnectStallTimer);
          reconnectStallTimer = null;
        }
        reconnectStallTimeoutBudgetMs = timeoutMs;
        reconnectStallRemainingMs = Math.max(1, Math.min(liveRemaining, timeoutMs));
        armReconnectStallSlice();
        return;
      }
      reconnectStallTurnId = turnId;
      reconnectStallTurnGeneration = turnStartGeneration;
      reconnectStallTimeoutBudgetMs = timeoutMs;
      reconnectStallRemainingMs = timeoutMs;
      armReconnectStallSlice();
    }

    function handleObservedUpstreamCapacity(
      signal: CodexUpstreamCapacitySignal,
      opts: { turnId?: string | null; emitNotice?: boolean } = {},
    ): void {
      if (closed || reconnectStallCleanupTurnId !== null) return;
      const targetTurnId = opts.turnId || currentTurnId || (isTurnStartPending ? reconnectStallTurnId : null);
      if (!targetTurnId || (!isTurnInFlight && !isTurnStartPending) || compactingTurnIds.has(targetTurnId)) return;
      if (!opts.turnId && pendingToolItemIds.size > 0) return;
      reconnectStallCapacitySignal = signal;
      if (signal.status === 502 || signal.status === 503 || signal.status === 504) {
        reconnectStallErrorStatus = signal.status;
      }
      armReconnectStall(targetTurnId, capacityStallTimeoutFor(signal));
      if (opts.emitNotice !== false && !reconnectStallCapacityNoticeEmitted) {
        reconnectStallCapacityNoticeEmitted = true;
        eventQueue.push({
          type: 'error',
          data: {
            reason: UPSTREAM_OVERLOAD_REASON,
            codexErrorInfo: 'serverOverloaded',
            ...(signal.status !== undefined ? { errorStatus: signal.status } : {}),
            message: CODEX_CAPACITY_ERROR_MESSAGE,
            isTerminal: false,
            willRetry: true,
          },
          source: 'codex',
        });
      }
    }
    function restoreReconnectStall(
      turnId: string,
      turnGeneration: number,
      remainingMs: number,
      capacitySignal: CodexUpstreamCapacitySignal | null = null,
      timeoutBudgetMs = CODEX_RECONNECT_STALL_TIMEOUT_MS,
    ): void {
      if (reconnectStallTimer || reconnectStallRemainingMs > 0) return;
      if (
        closed ||
        reconnectStallCleanupTurnId !== null ||
        !isTurnInFlight ||
        currentTurnId !== turnId ||
        turnStartGeneration !== turnGeneration ||
        compactingTurnIds.has(turnId)
      ) return;
      reconnectStallTurnId = turnId;
      reconnectStallTurnGeneration = turnGeneration;
      reconnectStallCapacitySignal = capacitySignal;
      reconnectStallTimeoutBudgetMs = timeoutBudgetMs;
      reconnectStallRemainingMs = Math.max(
        1,
        Math.min(remainingMs, timeoutBudgetMs),
      );
      armReconnectStallSlice();
    }

    function isReconnectRecoveryEvent(event: AgentEvent): boolean {
      if (event.type === 'text') {
        const text = (event.data as { text?: unknown } | null | undefined)?.text;
        return hasVisibleCodexText(text);
      }
      if (
        event.type === 'thinking' ||
        event.type === 'compact_boundary' ||
        event.type === 'tool_use' ||
        event.type === 'tool_result' ||
        event.type === 'tool_result_full' ||
        event.type === 'agent_task_update' ||
        event.type === 'image' ||
        event.type === 'done'
      ) {
        return true;
      }
      if (event.type === 'status') {
        return (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === false;
      }
      if (event.type !== 'error') return false;
      const data = event.data as { isTerminal?: unknown; willRetry?: unknown } | null | undefined;
      return data?.isTerminal === true || data?.willRetry === false ||
        (data?.isTerminal === undefined && data?.willRetry === undefined);
    }

    function observeReconnectStallEvent(event: AgentEvent): void {
      const data = event.data as {
        message?: unknown;
        isTerminal?: unknown;
        willRetry?: unknown;
        errorStatus?: unknown;
        reason?: unknown;
        codexErrorInfo?: unknown;
      } | null | undefined;
      const message = typeof data?.message === 'string' ? data.message : null;
      const isNonTerminalRetryError =
        event.type === 'error' &&
        data?.isTerminal !== true &&
        data?.willRetry !== false;
      const reconnectAttempt =
        isNonTerminalRetryError && message !== null ? parseReconnectAttemptMessage(message) : null;
      const isCapacityNotice =
        isNonTerminalRetryError &&
        (data?.reason === UPSTREAM_OVERLOAD_REASON || data?.codexErrorInfo === 'serverOverloaded');
      if (reconnectAttempt || isCapacityNotice) {
        if (isCapacityNotice && !reconnectStallCapacitySignal) {
          reconnectStallCapacitySignal = {
            code: 'server_overloaded',
            ...(typeof data?.errorStatus === 'number' ? { status: data.errorStatus } : {}),
            observedAt: Date.now(),
          };
        }
        armReconnectStall(
          currentTurnId,
          reconnectStallCapacitySignal
            ? capacityStallTimeoutFor(reconnectStallCapacitySignal)
            : CODEX_RECONNECT_STALL_TIMEOUT_MS,
        );
        // The queue probe sees only accepted root-turn events. Keep the latest
        // known gateway status within this retry episode; progress clears it.
        if (reconnectStallTurnId) {
          if (reconnectAttempt) reconnectStallAttempt = reconnectAttempt;
          if (data?.errorStatus === 502 || data?.errorStatus === 503 || data?.errorStatus === 504) {
            reconnectStallErrorStatus = data.errorStatus;
          }
        }
        return;
      }
      if (isReconnectRecoveryEvent(event)) {
        translatorRt.networkRetryNotice = null;
        consumeObservedCapacityAfterRecovery();
        clearReconnectStall();
        // Descendant/background events are filtered by the queue probe. Real
        // root-turn progress starts a new retry episode within the same turn.
        turnRetryTracker.reset();
      }
    }
    /**
     * Interrupt the current native turn after a watchdog timeout or a definitive
     * provider rejection. Use the same bounded cleanup before releasing a turn.
     */
    function interruptTurnForProviderFailure(opts?: {
      reason?: string;
      codexErrorInfo?: string;
      timeoutMs?: number;
      message?: string;
      logLabel?: string;
      ignorePendingTools?: boolean;
      allowPendingTurnStart?: boolean;
      modelRejectionError?: Parameters<typeof finishCodexSamplingTurn>[4];
      errorStatus?: number;
    }): void {
      if (closed) return;
      const pendingTurnId =
        opts?.allowPendingTurnStart && !isTurnInFlight && isTurnStartPending
          ? reconnectStallTurnId
          : null;
      if (!isTurnInFlight && !pendingTurnId) return;
      if (!opts?.ignorePendingTools && pendingToolItemIds.size > 0) return;
      const idleMs = opts?.timeoutMs ?? upstreamIdleTimeoutMs;
      const msSinceLast =
        upstreamIdleLastEventAt > 0 ? Date.now() - upstreamIdleLastEventAt : null;
      const turnId = currentTurnId ?? pendingTurnId;
      const timeoutReason = opts?.reason ?? 'upstream_response_idle_timeout';
      const isModelRejection = opts?.modelRejectionError !== undefined;
      const isCapacityStall = timeoutReason === UPSTREAM_OVERLOAD_REASON;
      const deferTurnCleanupUntilInterrupt =
        isModelRejection || isCapacityStall || timeoutReason === 'codex_reconnect_stalled' ||
        timeoutReason === 'upstream_response_idle_timeout';
      if (deferTurnCleanupUntilInterrupt && !pendingTurnId && turnId) {
        // Keep Session.isTurnRunning() true until the interrupt ACK (or the
        // close/retire fallback) settles. Desktop may already have received
        // the terminal error and queued a continuation by then.
        reconnectStallCleanupTurnId = turnId;
        reconnectStallDeferredTurnCompletion = null;
      }
      log.warn(opts?.logLabel ?? 'upstream-response-idle watchdog tripped — interrupting current turn', {
        idleMs,
        threadId,
        turnId,
        lastEventType: upstreamIdleLastEventType,
        msSinceLastEvent: msSinceLast,
      });
      // 先立终态墓碑:下面合成的本地收口据此走 suppressTerminalUi 分支(只清状态、
      // 不再推一遍终态 UI),迟到的 item / error 也一并被 stale guard 拦住。
      if (turnId) terminalErroredTurnIds.add(turnId);
      const timeoutData = {
        // reason 与 claude-code 侧共用同一稳定 key(renderer i18n 映射,规则 18);
        // message 仅作非 renderer 消费方(IM / orca / 日志)的英文兜底。
        reason: timeoutReason,
        ...(timeoutReason === 'codex_reconnect_stalled' ? {
          ...(reconnectStallAttempt && {
            reconnectAttempt: reconnectStallAttempt.attempt,
            reconnectMaxAttempts: reconnectStallAttempt.maxAttempts,
          }),
          pendingToolCount: pendingToolItemIds.size,
        } : {}),
        ...(opts?.errorStatus !== undefined ? { errorStatus: opts.errorStatus } : {}),
        ...(opts?.codexErrorInfo ? { codexErrorInfo: opts.codexErrorInfo } : {}),
        message: opts?.message ??
          (`The upstream response has been silent for ${Math.round(idleMs / 1000)}s; ` +
            'the turn was interrupted automatically to avoid hanging forever. ' +
            'You can send the next message to continue.'),
        isTerminal: true,
        ...(isModelRejection ? { willRetry: false } : {
          ...(isCapacityStall ? { willRetry: false } : {}),
          idleMs, lastEventType: upstreamIdleLastEventType, msSinceLastEvent: msSinceLast,
        }),
      };
      // Publish the failure only after interrupt settles: a late successful
      // completion must win, and recovery must not race the still-running turn.
      const deferTimeoutError =
        (isModelRejection || isCapacityStall || timeoutReason === 'codex_reconnect_stalled') &&
        !pendingTurnId && !!turnId;
      const interruptedSend = overloadRetry;
      let timeoutEmitted = false;
      const emitTimeout = (settled = false): void => {
        if (timeoutEmitted || closed) return;
        timeoutEmitted = true;
        if (!deferTimeoutError || !interruptedSend?.isCancelled()) {
          const assistantAttemptFailure = isModelRejection && turnId
            ? finishCodexSamplingTurn(translatorRt, threadId, turnId, 'failed', opts?.modelRejectionError)
            : undefined;
          if (assistantAttemptFailure && turnId) assistantReplyByTurn.delete(turnId);
          const unsettledUsage = takeUnsettledTurnUsage(turnId ?? undefined);
          eventQueue.push({
            type: 'error',
            data: {
              ...timeoutData,
              ...(assistantAttemptFailure ? { assistantAttemptFailure } : {}),
              ...(unsettledUsage ? { usage: unsettledUsage } : {}),
            },
            source: 'codex',
          });
        }
        if (deferTimeoutError && settled) {
          // Session drains terminal errors with an idle tail. Do not leave its
          // drain watchdog armed when Main cannot recover this thread.
          eventQueue.push({
            type: 'status',
            data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
            source: 'codex',
          });
        }
      };
      if (deferTimeoutError && !isModelRejection) {
        eventQueue.push({
          type: 'status',
          data: {
            status: 'Reconnecting...',
            ...usageTracker.snapshot(), isRunning: true,
          },
          source: 'codex',
        });
      } else if (!deferTimeoutError) emitTimeout();
      if (pendingTurnId) {
        // 重连提示可能早于 turnStarted 到达。此时 turn/start 仍在飞，不能只清掉
        // 看门狗：迟到的 response / turnStarted 必须被隔离，否则用户已经看到终态后
        // server 侧的 turn 仍可能被重新激活；同时关闭当前 handle，让下一次 send
        // 通过 Maker 的 lazy create 重建 transport。
        terminalErroredTurnIds.add(pendingTurnId);
        markInFlightStartsTerminallySettled();
        quarantineAllInFlightStarts();
        resetUpstreamIdleForTurnEnd();
        eventQueue.push({
          type: 'status',
          data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
          source: 'codex',
        });
        void (async () => {
          // pending turn/start 只证明这一轮 admission 卡住，不等于共享 app-server
          // 控制面已经死掉。沿用 active-turn watchdog 的双次有界 interrupt 判据：
          // ACK 成功时只关闭本 handle；只有两次 ACK 都失败才退役共享 host，避免连带
          // 杀掉同 host 上其它健康 session。
          const interruptPromise = interruptTurnForPermissionTighten(pendingTurnId, {
            suppressFailureEvent: true,
          });
          try {
            // thread/unsubscribe 失败不能在 interrupt 结果尚未确认时强退共享 host：
            // 同 host 上可能还有健康 session。这里只关闭当前 handle，不让 cleanup
            // 失败提前退役 host；最终 host 退役仍由下面的双 ACK 失败分支决定。
            await closeSessionHandle({ retireHostOnCleanupFailure: false });
          } catch (error: unknown) {
            log.warn('codex reconnect watchdog pending turn close threw', {
              turnId: pendingTurnId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          const interrupted = await interruptPromise;
          if (interrupted) return;
          try {
            await retireUnresponsiveHost(
              `codex app-server unresponsive: reconnecting for ${Math.round(idleMs / 1000)}s before turn/start completed`,
              // pending turn/start 只证明当前 admission 卡住。两次 ACK 等待期间，
              // 同一个共享 host 可能已被新 Session 复用；在真正退役点重新检查
              // active use，避免把新会话一起强杀。
              { failIfActive: true },
            );
          } catch (error: unknown) {
            log.warn('codex reconnect watchdog pending host retire threw', {
              turnId: pendingTurnId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        })();
        return;
      }
      resetUpstreamIdleForTurnEnd();
      if (!turnId) return;
      // 普通 upstream-idle 与 reconnect-stall 一样延后本地收口：自动续跑可能已经
      // 排期，ACK 前发新 turn 会撞上还在 interrupt 的旧 transport。compaction-storm
      // 等其它 reason 仍立即收口。
      if (!deferTurnCleanupUntilInterrupt) {
        handleTurnCompleted({
          threadId,
          turn: { id: turnId, status: 'failed' },
        } as TurnCompletedParams);
      }
      // 再让 daemon 侧那个 turn 也停下。ACK 成功时才清本地 busy；两次 ACK
      // 都失败则关闭当前 handle 并退役共享 host，期间排队的自动续跑不会
      // 进入旧 transport。
      const turnGenBeforeInterrupt = turnStartGeneration;
      void (async () => {
        // All ACK/release outcomes use the same authoritative-success decision.
        const settleInterruptedTurn = (fallback?: TurnCompletedParams): boolean => {
          const completedNormally = deferTimeoutError &&
            reconnectStallDeferredTurnCompletion?.turn.status === 'completed';
          if (completedNormally) terminalErroredTurnIds.delete(turnId);
          const settled = settleReconnectStallCleanup(turnId, fallback);
          if (settled && deferTimeoutError && !completedNormally) emitTimeout(true);
          return settled;
        };
        const interrupted = await interruptTurnForPermissionTighten(turnId, {
          suppressFailureEvent: true,
        });
        if (interrupted) {
          if (!settleInterruptedTurn({
              threadId,
              turn: { id: turnId, status: 'failed' },
            } as TurnCompletedParams)) clearReconnectStallCleanup(turnId);
          return;
        }
        if (settleInterruptedTurn()) {
          log.info('reconnect-stall turn completed while interrupt was settling; keeping shared host', {
            threadId,
            turnId,
          });
          return;
        }
        if (closed) {
          clearReconnectStallCleanup(turnId);
          return;
        }
        // 重连路径在等待窗口内仍保持原 turn busy；generation / turn 身份复核
        // 仍保留，防止其它内部路径真的换了 turn 后误关健康 handle。
        const reconnectCleanupTurnChanged = deferTurnCleanupUntilInterrupt
          ? !isTurnInFlight || currentTurnId !== turnId || turnStartGeneration !== turnGenBeforeInterrupt
          : isTurnInFlight || currentTurnId !== null || turnStartGeneration !== turnGenBeforeInterrupt;
        if (reconnectCleanupTurnChanged) {
          log.warn(
            'upstream-idle watchdog: this handle served a newer turn during the interrupt window — skipping close/retire',
            {
              threadId,
              stalledTurnId: turnId,
              currentTurnId,
              turnGenBeforeInterrupt,
              turnStartGeneration,
            },
          );
          clearReconnectStallCleanup(turnId);
          return;
        }
        // 走到这里有两种可能,处置相同:两次 ack 都超时(daemon 哑火),或 host 已被
        // 替换(stale —— 这个 handle 的 send 本来也会被 assertCurrentHost 拒掉)。
        // 两种情况下这个 handle 都已不可用,关掉它让上层重建是唯一正确的出路。
        log.error(
          'upstream-idle watchdog: turn interrupt not confirmed — closing this codex host so the next send rebuilds it',
          { threadId, turnId },
        );
        let completedDuringRelease = false;
        if (deferTimeoutError) {
          // Keep the terminal stream open through unsubscribe, including a failed
          // release. This caller closes the handle after publishing its one result.
          await releaseCurrentThreadSubscription('reconnect-stall subscription release', {
            retireHostOnFailure: false,
            closeHandleOnFailure: false,
          });
          completedDuringRelease = settleInterruptedTurn();
          if (!completedDuringRelease) emitTimeout();
        }
        try {
          // thread/unsubscribe 失败本身不能先强退共享 host：同 turn 的权威
          // completion 仍可能在 close 等待期间到达。先只终止当前 handle，等下方
          // completion 复核后再决定是否显式退役 host。
          await closeSessionHandle({ retireHostOnCleanupFailure: false });
        } catch (e) {
          log.warn('upstream-idle watchdog close threw', { error: String(e) });
        }
        const completedDuringClose = completedDuringRelease || settleInterruptedTurn();
        // closeSessionHandle 不碰 isTurnInFlight。延后收口的 idle / reconnect-stall
        // 在 ACK 失败后必须把本地 busy 放下，否则 isTurnRunning() 恒 true，自动续跑
        // 会被 SESSION_RUNNING 挡住，只能干等到 Session 观察到 eventQueue.end()。
        if (currentTurnId === turnId || currentTurnId === null) {
          isTurnInFlight = false;
          currentTurnId = null;
        }
        if (completedDuringClose) {
          log.info('reconnect-stall turn completed during handle close; keeping shared host', {
            threadId,
            turnId,
          });
          return;
        }
        // closeSessionHandle(...false) 只放掉本 thread 的订阅并结束自己的事件队列,
        // **共享的 AppServerHost 仍留在 this.hosts 缓存里** —— 下一次 lazy create
        // 会经 getHost 拿到同一个已确诊无响应的 app-server,立刻再卡一遍,等于没恢复
        // (review #944 第八轮 P1)。
        // turn/interrupt 是控制面 RPC,两次 ack 都超时说明整个 host 而不只是这个 thread
        // 出了问题,所以要连 host 一起退役。
        //
        // 放在 close 之后:retireHostKey(failIfActive:false) 会向仍挂着的订阅者广播强制
        // 退役的终态 transport error(让它们各自收口 turn 状态,见那里的注释);本会话已经
        // 推过自己的终态 error 并在 close 里解除了订阅,不必再收一遍。
        try {
          await retireUnresponsiveHost(
            isModelRejection
              ? 'codex app-server unresponsive: turn/interrupt after model rejection was never acknowledged'
              : `codex app-server unresponsive: no upstream activity for ${Math.round(idleMs / 1000)}s and turn/interrupt was never acknowledged`,
          );
        } catch (e) {
          log.warn('upstream-idle watchdog host retire threw', { error: String(e) });
        } finally {
          clearReconnectStallCleanup(turnId);
        }
      })();
    }
    // 装探针:此处仍远早于 handlers 注册(事件开始流动),不会漏掉任何一条。
    const rawEventQueuePush = eventQueue.push;
    eventQueue.push = (ev: AgentEvent): boolean => {
      if (ev.type === 'error' && (ev.data as { isTerminal?: boolean }).isTerminal === true) {
        cancelInteractionContinuation('terminal_error');
      }
      // 子代理卡帧只是"子线程有进展",不代表主 turn 还活着 —— 不参与静默计时与
      // reconnect 恢复判定,否则主 turn 哑火时会被子代理的心跳一直掩盖(review)。
      if (!emittingDescendantUpdate && ev.turnScope !== 'background') {
        observeReconnectStallEvent(ev);
        // 只有产品进展刷新 idle（白名单见 isTurnWatchdogLivenessEvent）；reconnect
        // 仍要看到 status（isRunning=false 算恢复）。
        if (isTurnWatchdogLivenessEvent(ev)) {
          watchdogActivityVersion += 1;
          upstreamIdleLastEventType = ev.type;
          upstreamIdleLastEventAt = Date.now();
          armUpstreamIdle();
        }
      }
      const accepted = rawEventQueuePush(ev);
      if (!accepted) releaseYieldContinuationEvent(ev);
      return accepted;
    };

    if (!opts.remoteHostId && sid && this.deps.subscribeCodexUpstreamCapacity) {
      unsubscribeUpstreamCapacity = this.deps.subscribeCodexUpstreamCapacity(
        sid,
        ({ threadId: eventThreadId, signal }) => {
          if (eventThreadId !== threadId) return;
          handleObservedUpstreamCapacity(signal);
        },
      );
    }

    // ── ServerRequest handlers (Phase 2 approval, Phase 5 dismiss-on-mode-change) ──
    const commandExecutionApproval = async (
      params: CommandExecutionRequestApprovalParams,
      rpc?: { requestId: string | number },
    ): Promise<CommandExecutionRequestApprovalResponse> => {
      if (hardReadOnly) return { decision: 'decline' };
      // buffered/墓碑 turn 的审批请求不得上 UI (codex R12 P1) — 孤儿直接拒。
      const turnGate = gateServerRequestTurn(params.turnId, params.threadId);
      if (turnGate === false) return { decision: 'decline' };
      if (turnGate instanceof Promise && !(await turnGate)) return { decision: 'decline' };
      // RPC identity owns cancellation; itemId remains the execution identity.
      const requestId = rpc ? serverInteractionId(rpc.requestId) : params.approvalId ?? params.itemId;
      if (rpc && resolvedWhileBufferedRequestIds.delete(String(rpc.requestId))) return { decision: 'cancel' };
      const decision = await awaitApprovalDecision(params.threadId, params.turnId, requestId, 'commandExecution', {
        kind: 'permission',
        requestId,
        toolUseId: params.itemId,
        toolName: params.kind === 'writeStdin' ? 'write_stdin' : 'exec',
        input: {
          ...commandExecutionDisplayInput(params.command ?? '', params.cwd ?? ''),
          ...(params.kind ? { approvalKind: params.kind } : {}),
          ...(params.environmentId ? { environmentId: params.environmentId } : {}),
          ...(params.networkApprovalContext ? { networkApprovalContext: params.networkApprovalContext } : {}),
        },
        title: params.kind === 'writeStdin' ? 'Allow Codex to send input to this terminal?' : 'Allow Codex to run this command?',
        description: params.reason ?? undefined,
        suggestions: commandSupportsAcceptForSession(params) ? codexSessionApprovalSuggestions() : undefined,
        metadata: params.reason ? { reason: params.reason } : undefined,
      }, {
        autoReviewAction: params.kind === 'writeStdin' || params.networkApprovalContext || params.environmentId
          ? { kind: 'other', description: JSON.stringify({ kind: params.kind ?? 'command', command: params.command, cwd: params.cwd, environmentId: params.environmentId, networkApprovalContext: params.networkApprovalContext }) }
          : {
          kind: 'exec',
          command: params.command ?? '',
          ...(opts.remoteHostId ? { destructivePathResolution: 'unavailable' as const } : {}),
          // 空串/空白 cwd 表示 server 上报了但内容不可用 → 按**未知**处理,不得回落成 workingDir
          // 当"区内"(copilot 报:那样会把未知/区外 cwd 误判为区内而放行)。
          ...(params.cwd?.trim()
            ? { cwd: params.cwd }
            : params.cwd === undefined
              ? { cwd: opts.workingDir }
              : { cwdUnknown: true }),
        },
        itemId: params.itemId,
      });
      return { decision: decision.decision };
    };

    const fileChangeApproval = async (
      params: FileChangeRequestApprovalParams,
      rpc?: { requestId: string | number },
    ): Promise<FileChangeRequestApprovalResponse> => {
      if (hardReadOnly) return { decision: 'decline' };
      // buffered/墓碑 turn 的审批请求不得上 UI (codex R12 P1) — 孤儿直接拒。
      const turnGate = gateServerRequestTurn(params.turnId, params.threadId);
      if (turnGate === false) return { decision: 'decline' };
      if (turnGate instanceof Promise && !(await turnGate)) return { decision: 'decline' };
      const requestId = rpc ? serverInteractionId(rpc.requestId) : params.itemId;
      if (rpc && resolvedWhileBufferedRequestIds.delete(String(rpc.requestId))) return { decision: 'cancel' };
      const activeChange = activeToolContexts.get(params.itemId);
      const changes = params.changes ?? (activeChange?.type === 'fileChange' && activeChange.turnId === params.turnId
        ? activeChange.changes : undefined);
      // Keep the full patch on the existing user-confirmation surface, but send
      // only destinations and change kinds to the independent utility reviewer.
      const changeEvidence = Array.isArray(changes) ? changes.map((change) => {
        const record = recordFromUnknown(change);
        const kind = recordFromUnknown(record?.kind);
        if (typeof record?.path !== 'string' || !record.path.trim()
          || !['add', 'delete', 'update'].includes(String(kind?.type))) return null;
        return { path: record.path, kind: { type: kind?.type,
          ...(typeof kind?.move_path === 'string' ? { move_path: kind.move_path } : {}),
        } };
      }) : undefined;
      const decision = await awaitApprovalDecision(params.threadId, params.turnId, requestId, 'fileChange', {
        kind: 'permission',
        requestId,
        toolUseId: params.itemId,
        toolName: 'file_change',
        input: { grantRoot: params.grantRoot ?? null, ...(changes ? { changes } : {}) },
        title: 'Allow Codex to change files?',
        description: params.reason ?? undefined,
        suggestions: codexSessionApprovalSuggestions(),
        metadata: params.reason ? { reason: params.reason } : undefined,
      }, {
        // Missing target evidence is sent to review as a protocol limitation, never
        // converted directly into a human prompt or treated as a workspace grant.
        autoReviewAction: Array.isArray(changes) && changes.length > 0
          ? changeEvidence?.every(Boolean)
            ? toolAutoReviewAction('file_change', { grantRoot: params.grantRoot ?? null, changes: changeEvidence })
            : { kind: 'other' }
          : { kind: 'file-write', path: params.grantRoot ?? undefined },
        itemId: params.itemId,
      });
      return { decision: decision.decision };
    };

    function recordFromUnknown(value: unknown): Record<string, unknown> | null {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      return value as Record<string, unknown>;
    }

    function stringFromMeta(meta: Record<string, unknown> | null, key: string): string | undefined {
      const value = meta?.[key];
      return typeof value === 'string' && value.trim() ? value : undefined;
    }

    function commandSupportsAcceptForSession(params: CommandExecutionRequestApprovalParams): boolean {
      const availableDecisions = params.availableDecisions;
      return !Array.isArray(availableDecisions) || availableDecisions.includes('acceptForSession');
    }

    function metaContainsSessionPersist(meta: Record<string, unknown> | null): boolean {
      const persist = meta?.persist;
      return persist === 'session' || (Array.isArray(persist) && persist.includes('session'));
    }

    function mcpElicitationMeta(params: McpServerElicitationRequestParams): Record<string, unknown> | null {
      if (params.mode !== 'form') return null;
      return recordFromUnknown(params._meta);
    }

    function isMcpToolApprovalElicitation(params: McpServerElicitationRequestParams): boolean {
      return stringFromMeta(mcpElicitationMeta(params), 'codex_approval_kind') === 'mcp_tool_call';
    }

    function mcpElicitationAllowsSession(params: McpServerElicitationRequestParams): boolean {
      return metaContainsSessionPersist(mcpElicitationMeta(params));
    }

    function mcpElicitationPermissionInput(params: McpServerElicitationRequestParams): Record<string, unknown> {
      const meta = mcpElicitationMeta(params);
      const input: Record<string, unknown> = {
        ...mcpToolApprovalContext(params),
        message: params.message,
      };
      const toolTitle = stringFromMeta(meta, 'tool_title');
      const toolDescription = stringFromMeta(meta, 'tool_description');
      if (toolTitle) input.toolTitle = toolTitle;
      if (toolDescription) input.toolDescription = toolDescription;
      if (meta?.tool_params_display != null) input.toolParamsDisplay = meta.tool_params_display;
      return input;
    }

    /**
     * MCP 调用的审阅证据必须是**原始调用**，不是确认卡的渲染结果。
     *
     * codex 会把同一份 tool_params 再渲染一份 tool_params_display 一起发给客户端
     * （codex-rs core/src/mcp_tool_call.rs 的 build_mcp_tool_approval_display_params：
     * 同一对象的逐字段副本，不是截断版）。两份都进证据等于把同一个动作数两遍 ——
     * 完整证据按 131,072 字符预算计量（MAX_AUTO_REVIEW_ACTION_TEXT_CHARS；另一个
     * 4,096 是同步静态解析自己的上限 MAX_AUTO_REVIEW_STATIC_TEXT_CHARS，超了只是
     * 转完整模型审阅，不是拦截），同一份几 KB 指令的参数被数两遍就凭空多出一倍。
     *
     * 这里只去掉**重复的那一份**：原始参数一字不删地保留，审阅模型看到的动作内容
     * 与之前完全一致，变的只是同一份内容不再被计两次。上下文（elicitation 的
     * message）本来就在 input 里，也不再重复一份。
     *
     * 另外要分清两件事：完整证据**真的**超预算时，裁决是 `ask`（交用户确认，见
     * 854c36412a），不是静默拦截。所以去掉副本不是为了「让调用通过」，而是让
     * 预算只按真实动作量计一次，别把普通调用误判成超限。
     */
    function mcpToolReviewAction(toolName: string, input: Record<string, unknown>): ReviewableAction {
      const rawInput: Record<string, unknown> = { ...input };
      delete rawInput.toolParamsDisplay;
      return { kind: 'other', description: JSON.stringify({ toolName, input: rawInput }) };
    }

    function mcpToolApprovalContext(params: McpServerElicitationRequestParams) {
      const meta = mcpElicitationMeta(params);
      let toolName = stringFromMeta(meta, 'tool_name');
      let toolParams = meta?.tool_params;
      // Older app-servers omit either field. Policy and presentation must use
      // the same evidence; never guess across concurrent tools or turns.
      if (!toolName || toolParams == null) {
        const matches = matchingActiveMcpTools(params);
        if (matches.length === 1) {
          toolName ??= matches[0].context.tool ?? undefined;
          toolParams ??= matches[0].context.arguments;
        }
      }
      return {
        serverName: params.serverName,
        ...(toolName ? { toolName } : {}),
        ...(toolParams != null ? { toolParams } : {}),
      };
    }

    function mcpInnerToolName(params: McpServerElicitationRequestParams): string | undefined {
      const context = mcpToolApprovalContext(params);
      return stringFromMeta(recordFromUnknown(context.toolParams), 'name');
    }

    function matchingActiveMcpTools(
      params: McpServerElicitationRequestParams,
    ): Array<{ itemId: string; context: ActiveToolContext }> {
      const toolName = stringFromMeta(mcpElicitationMeta(params), 'tool_name');
      const matches: Array<{
        itemId: string;
        context: ActiveToolContext;
      }> = [];
      for (const [itemId, context] of activeToolContexts) {
        if (
          context.type !== 'mcpToolCall' ||
          context.turnId !== params.turnId ||
          context.server !== params.serverName ||
          (toolName && context.tool !== toolName)
        ) {
          continue;
        }
        matches.push({ itemId, context });
      }
      return matches;
    }

    function mcpToolPluginId(
      params: McpServerElicitationRequestParams,
    ): string | null | undefined {
      const toolName = stringFromMeta(mcpElicitationMeta(params), 'tool_name');
      const matches = matchingActiveMcpTools(params);
      if (matches.length === 0 || (!toolName && matches.length !== 1)) {
        return undefined;
      }
      const pluginId = matches[0]?.context.pluginId;
      return matches.every(({ context }) => context.pluginId === pluginId)
        ? pluginId
        : undefined;
    }

    function activeMcpToolUseId(
      params: McpServerElicitationRequestParams,
    ): string | undefined {
      const matches = matchingActiveMcpTools(params);
      return matches.length === 1 ? matches[0]?.itemId : undefined;
    }

    const classifyMcpToolApprovalPolicy = (
      context: Parameters<NonNullable<AgentDeps['getMcpToolApprovalPolicy']>>[0],
    ) => {
      const classifier = this.deps.getMcpToolApprovalPolicy;
      if (!classifier) return 'prompt' as const;
      try {
        const policy = classifier(context);
        if (policy === 'auto-approve' || policy === 'prompt' || policy === 'prompt-each-time') {
          return policy;
        }
        log.error('invalid MCP approval policy -> prompt each time', {
          serverName: context.serverName,
          policy,
        });
      } catch (error) {
        log.error('MCP approval policy threw -> prompt each time', {
          serverName: context.serverName,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return 'prompt-each-time' as const;
    };

    const mcpToolApprovalPolicy = (params: McpServerElicitationRequestParams) =>
      classifyMcpToolApprovalPolicy(mcpToolApprovalContext(params));

    const mcpServerElicitation = async (
      params: McpServerElicitationRequestParams,
      rpc?: { requestId: string | number },
    ): Promise<McpServerElicitationRequestResponse> => {
      if (hardReadOnly) return { action: 'decline', content: null, _meta: null };
      // buffered/墓碑 turn 的 elicitation 不得上 UI / auto-approve (codex R12 P1)。
      const turnGate = gateServerRequestTurn(params.turnId, params.threadId);
      if (turnGate === false) return { action: 'decline', content: null, _meta: null };
      if (turnGate instanceof Promise && !(await turnGate)) {
        return { action: 'decline', content: null, _meta: null };
      }
      if (!isMcpToolApprovalElicitation(params)) {
        const rawId = rpc?.requestId ?? `mcp-elicitation:${++mcpElicitationSeq}`;
        const requestId = serverInteractionId(rawId);
        if (resolvedWhileBufferedRequestIds.delete(String(rawId))) return cancelledElicitation();
        const form = params.mode === 'form' ? parseMcpElicitationForm(params.requestedSchema, params.message) : undefined;
        const url = params.mode === 'url' ? mcpElicitationUrl(params.url) : undefined;
        if (!form && !url) {
          eventQueue.push({ type: 'error', data: {
            message: `Cindy cannot display this MCP request from ${params.serverName} (${params.mode}). Ask the server to use an ordinary non-secret text, boolean or single-choice form, or an HTTP(S) link. Unsupported schema constraints (including pattern/format) cannot be accepted.`,
            isTerminal: false,
          }, source: 'codex' });
          return cancelledElicitation();
        }
        // Elicitation asks for information/completion, never permission to run a
        // tool: Full access, Auto review and mode changes must not answer it.
        return elicitationBroker.track({ connectionId, requestId: rawId, kind: 'mcp_elicitation',
          threadId: params.threadId, turnId: params.turnId }, async (settle) => {
          const decision = await dispatchInteraction(form ? {
            kind: 'ask_user_question', requestId, questions: form.questions,
          } : {
            kind: 'permission', requestId, toolName: 'mcp_url',
            title: params.serverName, description: params.message, input: { url: url!, serverName: params.serverName },
          });
          const content = form ? mcpElicitationFormContent(form, decision) : null;
          const accepted = form ? content !== undefined : decision.kind === 'permission' && decision.behavior === 'allow';
          settle({ action: accepted ? 'accept' : 'cancel', content: content ?? null, _meta: null });
        });
      }

      const capabilityRoute = findCapabilityRouteOverride(
        capabilityRoutingPolicy,
        {
          harness: 'codex',
          surface: 'mcp',
          id: params.serverName,
        },
      );
      if (
        capabilityRoute &&
        params.turnId &&
        !(await waitForPendingCapabilitySteers(params.turnId))
      ) {
        log.warn('Codex MCP invocation blocked while its steer turn became inactive', {
          serverName: params.serverName,
          turnId: params.turnId,
          capabilityId: capabilityRoute.capabilityId,
        });
        return { action: 'decline', content: null, _meta: null };
      }
      const activePluginId = capabilityRoute
        ? mcpToolPluginId(params)
        : undefined;
      if (capabilityRoute && activePluginId === undefined) {
        log.warn('Codex MCP invocation blocked because plugin provenance is unavailable', {
          serverName: params.serverName,
          capabilityId: capabilityRoute.capabilityId,
        });
        return { action: 'decline', content: null, _meta: null };
      }
      const isRoutedSource =
        capabilityRoute != null &&
        activePluginId === capabilityRoute.source.containerId;
      if (
        capabilityRoute &&
        isRoutedSource &&
        !isCapabilityRouteInvocationAllowed(
          capabilityRoute,
          params.turnId
            ? capabilitySelectionTextByTurnId.get(params.turnId)
              ?? capabilitySelectionTextByThreadId.get(params.threadId)
              ?? ''
            : capabilitySelectionTextByThreadId.get(params.threadId) ?? '',
        )
      ) {
        log.warn('Codex MCP invocation blocked by host capability routing', {
          serverName: params.serverName,
          capabilityId: capabilityRoute.capabilityId,
          invocation: capabilityRoute.invocation,
        });
        return { action: 'decline', content: null, _meta: null };
      }
      if (capabilityRoute && !isRoutedSource) {
        log.debug('Codex MCP routing skipped for a non-target source', {
          serverName: params.serverName,
          capabilityId: capabilityRoute.capabilityId,
          activePluginId,
        });
      }

      // Host policy 可在 outer call_tool 的 metadata 中识别渐进式 server 的
      // inner action。查询继续静默，高风险 action 逐次确认且不得持久化授权。
      const approvalPolicy = mcpToolApprovalPolicy(params);
      const policyPermissionInput = mcpElicitationPermissionInput(params);
      const reviewEvidence = this.deps.getMcpToolApprovalEvidence?.(mcpToolApprovalContext(params));
      const turnPolicyForcePrompt = forceTurnConfirmation(
        `mcp:${params.serverName}`,
        policyPermissionInput,
      );
      const meta = mcpElicitationMeta(params);
      const toolTitle = stringFromMeta(meta, 'tool_title');
      const innerToolName = mcpInnerToolName(params);
      const toolUseId = activeMcpToolUseId(params);
      const requestId = rpc ? serverInteractionId(rpc.requestId) : `mcp-elicitation:${params.serverName}:${params.turnId ?? params.threadId}:${++mcpElicitationSeq}`;
      if (rpc && resolvedWhileBufferedRequestIds.delete(String(rpc.requestId))) return { action: 'cancel', content: null, _meta: null };
      const decision = await awaitApprovalDecision(
        params.threadId,
        params.turnId,
        requestId,
        'mcpServerElicitation',
        {
          kind: 'permission',
          requestId,
          ...(toolUseId ? { toolUseId } : {}),
          toolName: `mcp:${params.serverName}`,
          input: policyPermissionInput,
          title: `Allow Codex to use ${innerToolName ?? toolTitle ?? params.serverName}?`,
          description: params.message,
          suggestions:
            approvalPolicy !== 'prompt-each-time' && mcpElicitationAllowsSession(params)
              ? codexSessionApprovalSuggestions()
              : undefined,
        },
        // 逐次标记只限制 Ask/Auto 的授权记忆，不覆盖 Full access。
        {
          forcePrompt:
            turnPolicyForcePrompt || approvalPolicy === 'prompt-each-time',
          hostAutoApprove: approvalPolicy === 'auto-approve',
          // Display text is not execution evidence. An absent argument payload
          // must hit the shared missing-evidence denial, never reach AI as a
          // seemingly complete action made only of server/title/message fields.
          // Present arguments are reviewed as the raw call: the confirmation
          // card's rendering of the same arguments must not be counted twice
          // against the review budget (see mcpToolReviewAction).
          autoReviewAction: policyPermissionInput.toolParams === undefined
            ? { kind: 'other' as const, description: undefined }
            : mcpToolReviewAction(`mcp:${params.serverName}`, reviewEvidence === undefined
              ? policyPermissionInput : { ...policyPermissionInput, toolParams: reviewEvidence }),
          ...(toolUseId ? { itemId: toolUseId } : {}),
        },
      );

      if (decision.decision === 'accept') {
        return { action: 'accept', content: null, _meta: null };
      }
      if (decision.decision === 'acceptForSession') {
        return approvalPolicy === 'prompt-each-time'
          ? { action: 'accept', content: null, _meta: null }
          : { action: 'accept', content: null, _meta: { persist: 'session' } };
      }
      if (decision.decision === 'cancel') {
        return { action: 'cancel', content: null, _meta: null };
      }
      return { action: 'decline', content: null, _meta: null };
    };

    const permissionsApproval = async (
      params: PermissionsRequestApprovalParams,
      rpc?: { requestId: string | number },
    ): Promise<PermissionsRequestApprovalResponse> => {
      if (hardReadOnly) return { permissions: {}, scope: 'turn' };
      // buffered/墓碑 turn 的审批请求不得上 UI (codex R12 P1) — 孤儿直接拒
      // (空 permissions 即拒绝授权, 与非 accept 分支同款)。
      const turnGate = gateServerRequestTurn(params.turnId, params.threadId);
      if (turnGate === false) return { permissions: {}, scope: 'turn' };
      if (turnGate instanceof Promise && !(await turnGate)) return { permissions: {}, scope: 'turn' };
      const requestId = rpc ? serverInteractionId(rpc.requestId) : params.itemId ?? params.turnId;
      if (rpc && resolvedWhileBufferedRequestIds.delete(String(rpc.requestId))) return { permissions: {}, scope: 'turn' };
      // Capability changes share the same decision lifecycle as command approvals.
      // Auto reviews their complete permission payload rather than inventing a command.
      const decision = await awaitApprovalDecision(params.threadId, params.turnId, requestId, 'commandExecution', {
        kind: 'permission',
        requestId,
        ...(params.itemId ? { toolUseId: params.itemId } : {}),
        toolName: 'permissions',
        input: { permissions: params.permissions },
        title: 'Allow Codex to use these permissions?',
        description: params.reason ?? undefined,
        suggestions: codexSessionApprovalSuggestions(),
        metadata: params.reason ? { reason: params.reason } : undefined,
      }, { itemId: params.itemId ?? undefined });
      if (decision.decision === 'accept') {
        return { permissions: params.permissions as Record<string, unknown>, scope: 'turn' };
      }
      if (decision.decision === 'acceptForSession') {
        return { permissions: params.permissions as Record<string, unknown>, scope: 'session' };
      }
      return { permissions: {}, scope: 'turn' };
    };

    function activeToolContextFromItem(
      item: unknown,
      turnId?: string | null,
    ): { id: string; ctx: ActiveToolContext } | null {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id : '';
      if (!id) return null;
      if (rec.type === 'fileChange') {
        return { id, ctx: { type: 'fileChange', turnId, changes: rec.changes } };
      }
      if (rec.type === 'mcpToolCall') {
        return {
          id,
          ctx: {
            type: 'mcpToolCall',
            arguments: rec.arguments,
            turnId,
            server: typeof rec.server === 'string' ? rec.server : null,
            pluginId:
              typeof rec.pluginId === 'string'
                ? rec.pluginId
                : rec.pluginId === null
                  ? null
                  : undefined,
            tool: typeof rec.tool === 'string' ? rec.tool : null,
          },
        };
      }
      if (rec.type === 'dynamicToolCall') {
        return {
          id,
          ctx: {
            type: 'dynamicToolCall',
            turnId,
            namespace: typeof rec.namespace === 'string' ? rec.namespace : null,
            tool: typeof rec.tool === 'string' ? rec.tool : null,
          },
        };
      }
      return null;
    }

    function noteActiveToolContext(item: unknown, turnId?: string | null): void {
      const active = activeToolContextFromItem(item, turnId);
      if (!active) return;
      if (
        completedActiveToolTurns.has(active.id)
        && completedActiveToolTurns.get(active.id) === turnId
      ) return;
      activeToolContexts.set(active.id, active.ctx);
    }

    function completeActiveToolContext(item: unknown, turnId?: string | null): void {
      if (!item || typeof item !== 'object') return;
      const itemId = typeof (item as Record<string, unknown>).id === 'string'
        ? (item as Record<string, unknown>).id as string
        : '';
      if (!itemId) return;
      activeToolContexts.delete(itemId);
      completedActiveToolTurns.set(itemId, turnId);
    }

    function activeDynamicToolUseId(params: DynamicToolCallParams): string | undefined {
      const matches = [...activeToolContexts.entries()].filter(([, context]) =>
        context.type === 'dynamicToolCall'
        && context.turnId === params.turnId
        && context.namespace === params.namespace
        && context.tool === params.tool,
      );
      const exact = matches.find(([itemId]) => itemId === params.callId);
      if (exact) return exact[0];
      return matches.length === 1 ? matches[0]?.[0] : undefined;
    }

    function clearActiveToolContextsForTurn(turnId: string): void {
      for (const [key, denial] of approvalDenials) {
        if (denial.turnId === turnId) approvalDenials.delete(key);
      }
      for (const [itemId, ctx] of activeToolContexts) {
        if (ctx.turnId === turnId) activeToolContexts.delete(itemId);
      }
      for (const [itemId, completedTurnId] of completedActiveToolTurns) {
        if (completedTurnId === turnId) completedActiveToolTurns.delete(itemId);
      }
      // Lifecycle callers dismiss the broker entries first. Wake joined waiters
      // before dropping the lookup maps so they can observe that their request
      // is no longer pending instead of reopening the interaction.
      const pendingForTurn = pendingUserInputByTurn.get(turnId);
      if (pendingForTurn) {
        for (const pendingInteraction of pendingForTurn.values()) {
          pendingInteraction.cancel();
        }
      }
      for (const [requestId, pending] of pendingUserInputOwnerByRequestId) {
        if (pending.turnId === turnId) pendingUserInputOwnerByRequestId.delete(requestId);
      }
      submittedUserInputByTurn.delete(turnId);
      pendingUserInputByTurn.delete(turnId);
    }

    function clearAllPendingUserInputInteractions(): void {
      // Keep the same broker-dismiss-before-wake ordering as the per-turn path.
      for (const pendingForTurn of pendingUserInputByTurn.values()) {
        for (const pendingInteraction of pendingForTurn.values()) {
          pendingInteraction.cancel();
        }
      }
      pendingUserInputByTurn.clear();
      pendingUserInputOwnerByRequestId.clear();
    }

    function forgetPendingUserInputRequest(requestId: string): void {
      const pending = pendingUserInputOwnerByRequestId.get(requestId);
      if (!pending) return;
      pendingUserInputOwnerByRequestId.delete(requestId);
      pending.pendingInteraction.cancel();
      if (pending.pendingForTurn.get(pending.fingerprint) !== pending.pendingInteraction) return;
      pending.pendingForTurn.delete(pending.fingerprint);
      if (
        pending.pendingForTurn.size === 0
        && pendingUserInputByTurn.get(pending.turnId) === pending.pendingForTurn
      ) {
        pendingUserInputByTurn.delete(pending.turnId);
      }
    }

    function classifyToolContext(ctx: ActiveToolContext | undefined): 'ask_user_question' | 'permission' {
      if (!ctx) return 'ask_user_question';
      if (ctx.type === 'mcpToolCall' || ctx.type === 'fileChange') return 'permission';
      if (ctx.type === 'dynamicToolCall') {
        return isAskUserDynamicTool({ namespace: ctx.namespace ?? '', tool: ctx.tool ?? '' })
          ? 'ask_user_question'
          : 'permission';
      }
      return 'ask_user_question';
    }

    async function askUserViaInteraction(
      requestId: string,
      questions: ToolRequestUserInputQuestion[],
      turnId?: string | null,
      isRequestPending: () => boolean = () => true,
      toolUseId?: string,
      isBlocking?: boolean,
    ): Promise<ToolRequestUserInputResponse> {
      if (questions.some((q) => q.isSecret)) {
        log.warn('requestUserInput secret question refused', {
          requestId,
          questionCount: questions.length,
        });
        return emptyUserInputResponse(questions);
      }
      // Synchronous aliases may share a pending/submitted response by content.
      const fingerprint = turnId ? userInputQuestionsFingerprint(questions) : null;
      const submittedForTurn = turnId ? submittedUserInputByTurn.get(turnId) : undefined;
      const replay = fingerprint ? submittedForTurn?.get(fingerprint) : undefined;
      if (replay) {
        log.info('reusing submitted answer for duplicate same-turn user input request', {
          requestId,
          turnId,
          questionCount: questions.length,
        });
        return responseFromUserInputAnswersByPosition(questions, replay);
      }

      let pendingForTurn = turnId ? pendingUserInputByTurn.get(turnId) : undefined;
      const pendingReplay = fingerprint ? pendingForTurn?.get(fingerprint) : undefined;
      if (pendingReplay) {
        log.info('joining duplicate same-turn user input request', {
          requestId,
          turnId,
          questionCount: questions.length,
        });
        const joined = await Promise.race([
          pendingReplay.interactionPromise.then((answersByPosition) => ({
            kind: 'answered' as const,
            answersByPosition,
          })),
          pendingReplay.cancelledPromise.then(() => ({ kind: 'cancelled' as const })),
        ]);
        if (joined.kind === 'cancelled') {
          log.debug('joined duplicate same-turn user input request cancelled', {
            requestId,
            turnId,
          });
          return isRequestPending()
            ? askUserViaInteraction(requestId, questions, turnId, isRequestPending, toolUseId, isBlocking)
            : emptyUserInputResponse(questions);
        }
        return responseFromUserInputAnswersByPosition(questions, joined.answersByPosition);
      }

      const interactionPromise = (async (): Promise<UserInputAnswersByPosition> => {
        liveAskUserByRequestId.set(requestId, {
          requestId,
          turnId: turnId ?? null,
          questions,
          detached: false,
          continuationStarted: false,
          permissionPolicy: activeTurnPermissionPolicy,
          capabilitySelectionText: (
            (turnId ? capabilitySelectionTextByTurnId.get(turnId) : undefined)
            ?? capabilitySelectionTextByThreadId.get(threadId)
            ?? ''
          ),
          autoReviewIntent: currentAutoReviewIntent,
        });
        const decision = await dispatchInteraction({
          kind: 'ask_user_question',
          requestId,
          ...(toolUseId ? { toolUseId } : {}),
          questions: questionsToAskUserItems(questions),
          ...(isBlocking === false ? { isBlocking: false } : {}),
        });
        if (decision.kind !== 'ask_user_question') {
          log.warn('requestUserInput got mismatched ask decision', { requestId, decKind: decision.kind });
          finishInteractionWithoutFollowUp(requestId);
          return questions.map(() => []);
        }
        const live = liveAskUserByRequestId.get(requestId);
        // Stop/supersession may win while the UI response is already in flight.
        if (!live) return questions.map(() => []);
        // The host has resolved the card. A synchronous completion during steer
        // must not mark it expired while the outer promise is still unwinding.
        liveAskUserByRequestId.delete(requestId);
        const answersByPosition = userInputAnswersByPosition(
          questions,
          responseFromAskUserAnswers(questions, decision.answers),
        );
        // 澄清必须锚在发起提问那一轮的审查意图上。卡片挂起期间后续 turn 可能改写
        // currentAutoReviewIntent；plan_review 已用 planRequestAutoReviewIntent 防漂。
        const continuationAutoReviewIntent = composeAutoReviewIntentWithClarification(
          live?.autoReviewIntent ?? currentAutoReviewIntent,
          questions.map((q) => ({ question: q.question, answer: decision.answers[q.id] ?? decision.answers[q.question] ?? '' })),
        );
        setAutoReviewIntent(continuationAutoReviewIntent);
        if (
          live
          && live.detached
          && !live.continuationStarted
          && decision.dismissed !== true
        ) {
          live.continuationStarted = true;
          // Pass the applied, normalized snapshot so send can reuse this transition.
          void startAskUserContinuation(live, decision.answers ?? {}, currentAutoReviewIntent);
        } else if (live?.detached && decision.dismissed === true) {
          finishInteractionWithoutFollowUp(requestId);
        }
        return answersByPosition;
      })();

      let cancelPendingInteraction!: () => void;
      const cancelledPromise = new Promise<void>((resolve) => {
        cancelPendingInteraction = resolve;
      });
      const pendingInteraction: PendingUserInputInteraction = {
        interactionPromise,
        cancelledPromise,
        cancel: cancelPendingInteraction,
      };

      if (turnId && fingerprint) {
        pendingForTurn ??= new Map<string, PendingUserInputInteraction>();
        pendingForTurn.set(fingerprint, pendingInteraction);
        if (!pendingUserInputByTurn.has(turnId)) {
          pendingUserInputByTurn.set(turnId, pendingForTurn);
        }
        pendingUserInputOwnerByRequestId.set(requestId, {
          turnId,
          fingerprint,
          pendingForTurn,
          pendingInteraction,
        });
      }

      try {
        const answersByPosition = await interactionPromise;
        if (
          turnId
          && fingerprint
          && pendingUserInputByTurn.get(turnId) === pendingForTurn
          && pendingForTurn?.get(fingerprint) === pendingInteraction
          && hasSubmittedUserInput(answersByPosition)
        ) {
          const nextSubmittedForTurn = submittedUserInputByTurn.get(turnId)
            ?? new Map<string, UserInputAnswersByPosition>();
          nextSubmittedForTurn.set(fingerprint, answersByPosition);
          if (!submittedUserInputByTurn.has(turnId)) {
            submittedUserInputByTurn.set(turnId, nextSubmittedForTurn);
          }
        }
        return responseFromUserInputAnswersByPosition(questions, answersByPosition);
      } finally {
        liveAskUserByRequestId.delete(requestId);
        const ownedPending = pendingUserInputOwnerByRequestId.get(requestId);
        if (ownedPending?.pendingInteraction === pendingInteraction) {
          pendingUserInputOwnerByRequestId.delete(requestId);
        }
        if (turnId && fingerprint && pendingForTurn?.get(fingerprint) === pendingInteraction) {
          pendingForTurn.delete(fingerprint);
          if (
            pendingForTurn.size === 0
            && pendingUserInputByTurn.get(turnId) === pendingForTurn
          ) {
            pendingUserInputByTurn.delete(turnId);
          }
        }
      }
    }

    function interceptAsyncUserInput(
      params: { threadId: string; turnId: string; item: ItemEnvelope },
      phase: 'started' | 'updated' | 'completed',
    ): boolean {
      const rawQuestions = asyncUserInputQuestions(params.item);
      if (!rawQuestions) return false;
      // The question card owns the question text and answer history; suppress duplicate fallback prose.
      if (phase !== 'completed' || reviewMode || params.threadId !== threadId) return true;
      let seen = asyncQuestionItemsByTurn.get(params.turnId);
      if (seen?.has(params.item.id)) return true;
      if (!seen) asyncQuestionItemsByTurn.set(params.turnId, seen = new Set());
      seen.add(params.item.id);
      const requestId = serverInteractionId(`async:${params.turnId}:${params.item.id}`);
      // Native async messages have no response RPC. Session owns their lifetime and
      // delivers accepted answers through the same input path as every other harness.
      void dispatchInteraction({ kind: 'ask_user_question', requestId, delivery: 'async',
        questions: questionsToAskUserItems(normalizeRequestUserInputQuestions(rawQuestions)) })
        .catch((error: unknown) => log.warn('async user input interaction failed', { requestId, error: String(error) }));
      return true;
    }

    async function requestUserInputAsPermission(
      requestId: string,
      params: ToolRequestUserInputParams,
      questions: ToolRequestUserInputQuestion[],
    ): Promise<ToolRequestUserInputResponse> {
      const ctx = activeToolContexts.get(params.itemId);
      const toolName = ctx?.type === 'mcpToolCall'
        ? `mcp:${ctx.server ?? 'unknown'}:${ctx.tool ?? 'unknown'}`
        : ctx?.type === 'dynamicToolCall'
          ? `dynamic:${ctx.namespace ? `${ctx.namespace}:` : ''}${ctx.tool ?? 'unknown'}`
          : 'request_user_input';
      const decision = await dispatchInteraction({
        kind: 'permission',
        requestId,
        toolUseId: params.itemId,
        toolName,
        input: {
          itemId: params.itemId,
          questions: questions.map((q) => ({
            id: q.id,
            header: q.header,
            question: q.question,
            options: q.options,
          })),
        },
        title: 'Allow this tool to ask for user input?',
        description: questions.map((q) => q.question).filter(Boolean).join('\n'),
        metadata: {
          threadId: params.threadId,
          turnId: params.turnId,
          itemId: params.itemId,
          userInputKind: 'tool_side_effect',
        },
      });
      if (decision.kind !== 'permission') {
        log.warn('requestUserInput permission got mismatched decision', { requestId, decKind: decision.kind });
        return emptyUserInputResponse(questions);
      }
      return responseFromPermissionDecision(questions, decision);
    }

    const requestUserInput = async (
      params: ToolRequestUserInputParams,
      meta: { requestId: string | number },
    ): Promise<ToolRequestUserInputResponse> => {
      if (hardReadOnly) return { answers: {} };
      // buffered/墓碑 turn 的输入请求不得上 UI (codex R12 P1) — 空 answers 即拒。
      const turnGate = gateServerRequestTurn(params.turnId, params.threadId);
      if (turnGate === false) return { answers: {} };
      if (turnGate instanceof Promise && !(await turnGate)) return { answers: {} };
      const requestId = serverInteractionId(meta.requestId);
      // 挂起期间服务端已取消本请求 (greptile R13 P1): 直接回空响应, 不注册
      // broker 不上 UI — 否则 UI 会等一个服务端已结束的交互, 用户提交后向
      // 已结束请求发迟到响应。
      if (resolvedWhileBufferedRequestIds.delete(String(meta.requestId))) return { answers: {} };
      const questions = normalizeRequestUserInputQuestions(params.questions);
      if (questions.length === 0) return { answers: {} };
      // Codex 0.145 emits an MCP tool's item/started notification before it
      // requests fallback approval through requestUserInput. Therefore an
      // unknown descendant item is not a permission race: fail closed instead
      // of adding a timer that can either hang or reject a legitimate request.
      const activeToolContext = activeToolContexts.get(params.itemId);
      const kind = classifyToolContext(activeToolContext);
      if (kind === 'ask_user_question' && params.threadId !== threadId) {
        log.warn('native requestUserInput rejected for descendant user question', {
          requestId,
          threadId: params.threadId,
          rootThreadId: threadId,
          turnId: params.turnId,
          itemId: params.itemId,
        });
        return rejectedUserInputResponse(questions, CODEX_SUBAGENT_NATIVE_USER_INPUT_DENIAL_MESSAGE);
      }
      const hasToolGenerationBoundary =
        activeToolContext?.type === 'mcpToolCall'
        || activeToolContext?.type === 'dynamicToolCall';
      log.debug('native requestUserInput received', {
        requestId,
        threadId: params.threadId,
        turnId: params.turnId,
        itemId: params.itemId,
        kind,
        questionCount: questions.length,
      });
      const waitForUserInput = () => userInputBroker.track(
        {
          kind: 'request_user_input',
          connectionId,
          requestId: meta.requestId,
          threadId: params.threadId,
          turnId: params.turnId,
          itemId: params.itemId,
        },
        async (settle) => {
          const response = kind === 'permission'
            ? await requestUserInputAsPermission(requestId, params, questions)
            : await askUserViaInteraction(
                requestId,
                questions,
                params.turnId,
                () => userInputBroker.has({ connectionId, requestId: meta.requestId }),
                params.itemId,
                params.isBlocking,
              );
          settle(response);
        },
      );
      // mcpToolCall/dynamicToolCall already pause generation through their item
      // lifecycle. Only the native fallback needs its own human-wait boundary.
      return kind === 'ask_user_question' && !hasToolGenerationBoundary
        ? withCodexGenerationPaused(
            params.threadId,
            params.turnId,
            `user-input:${requestId}`,
            waitForUserInput,
          )
        : waitForUserInput();
    };

    const dynamicToolCall = async (
      params: DynamicToolCallParams,
      meta: { requestId: string | number },
    ): Promise<DynamicToolCallResponse> => {
      if (hardReadOnly && process.platform !== 'win32') {
        return {
          contentItems: [{ type: 'inputText', text: 'Cindy Review does not allow dynamic tools.' }],
          success: false,
        };
      }
      // buffered/墓碑 turn 的 tool call 不得上 UI (codex R12 P1)。
      const turnGate = gateServerRequestTurn(params.turnId, params.threadId);
      if (turnGate === false) {
        return {
          contentItems: [
            { type: 'inputText', text: 'Request was rejected because the owning turn is no longer active.' },
          ],
          success: false,
        };
      }
      if (turnGate instanceof Promise && !(await turnGate)) {
        return {
          contentItems: [
            { type: 'inputText', text: 'Request was rejected because the owning turn is no longer active.' },
          ],
          success: false,
        };
      }
      if (hardReadOnly) {
        const readIsActive = () => !closed && isCurrentHost()
          && params.threadId === threadId && params.turnId === currentTurnId
          && !turnInterruptOrigins.has(params.turnId)
          && !resolvedWhileBufferedRequestIds.has(String(meta.requestId));
        if (!readIsActive() || params.namespace) return reviewReadDenied();
        const response = await callReviewReadTool(params.tool, params.arguments, opts.workingDir, reviewReadGrants);
        return await gateServerRequestTurn(params.turnId, params.threadId) && readIsActive()
          ? response : reviewReadDenied();
      }
      const toolUseId = activeDynamicToolUseId(params);
      if (isAskUserDynamicTool(params)) {
        // Codex app-server keeps dynamic tools at the root thread and may make
        // them callable from descendant threads. User interaction is a
        // root-owned capability: a native subagent must report the question to
        // its parent instead of opening a Cindy card of its own.
        if (params.threadId !== threadId) {
          return {
            contentItems: [{
              type: 'inputText',
              text: CODEX_SUBAGENT_ASK_USER_QUESTION_DENIAL_MESSAGE,
            }],
            success: false,
          };
        }
        const requestId = serverInteractionId(meta.requestId);
        // 挂起期间服务端已取消本请求 (greptile R13 P1): 直接回失败响应, 不注册
        // broker 不上 UI (与 resolved 的 cancel 响应同款文案)。
        if (resolvedWhileBufferedRequestIds.delete(String(meta.requestId))) {
          return {
            contentItems: [{ type: 'inputText', text: 'Request was resolved before user input was submitted.' }],
            success: false,
          };
        }
        const questions = normalizeDynamicAskUserQuestions(params.arguments);
        if (questions.length === 0) {
          return {
            contentItems: [{ type: 'inputText', text: 'No valid questions were provided.' }],
            success: false,
          };
        }
        return dynamicToolBroker.track(
          {
            kind: 'dynamic_tool',
            connectionId,
            requestId: meta.requestId,
            threadId: params.threadId,
            turnId: params.turnId,
            itemId: params.callId,
          },
          async (settle) => {
            const response = await askUserViaInteraction(
              requestId,
              questions,
              params.turnId,
              () => dynamicToolBroker.has({ connectionId, requestId: meta.requestId }),
              toolUseId,
            );
            settle(dynamicToolResponseFromUserInput(response));
          },
        );
      }

      return {
        contentItems: [{ type: 'inputText', text: `Unsupported dynamic tool: ${params.tool}` }],
        success: false,
      };
    };

    function handleServerRequestResolved(params: ServerRequestResolvedNotification['params']): void {
      const requestId = String(params.requestId);
      const uiRequestId = serverInteractionId(params.requestId);
      const approvalKey = pendingApprovals.has(uiRequestId) ? uiRequestId : requestId;
      const pendingApproval = pendingApprovals.get(approvalKey);
      let approvalCancelled = false;
      if (pendingApproval && !pendingApproval.settled) {
        pendingApproval.settled = true;
        pendingApprovals.delete(approvalKey);
        pendingApproval.resolve('decline');
        approvalCancelled = true;
      }
      const brokerKey = { connectionId, requestId: params.requestId };
      const userInputPending = userInputBroker.has(brokerKey);
      const dynamicPending = dynamicToolBroker.has(brokerKey);
      const elicitationCancelled = elicitationBroker.cancel(brokerKey, cancelledElicitation());
      if (elicitationCancelled) dismissLiveAskUser(uiRequestId, 'server_request_resolved');
      if (userInputPending || dynamicPending) {
        // Wake joined duplicates before settling the owner's outer broker
        // response. Also remove the live question synchronously: turn/completed
        // can arrive before the UI resolves the dismissed card, and must not
        // retain a human continuation for an already-cancelled request.
        dismissLiveAskUser(uiRequestId, 'server_request_resolved');
      }
      const userInputCancelled = userInputBroker.cancel(
        brokerKey,
        { answers: {} },
      );
      const dynamicCancelled = dynamicToolBroker.cancel(
        brokerKey,
        {
          contentItems: [{ type: 'inputText', text: 'Request was resolved before user input was submitted.' }],
          success: false,
        },
      );
      if (approvalCancelled) {
        eventQueue.push({
          type: 'interaction_dismissed',
          data: { requestId: approvalKey, reason: 'server_request_resolved', resolvedAs: 'deny' },
          source: 'codex',
        });
      }
      if (!approvalCancelled && !userInputCancelled && !dynamicCancelled && !elicitationCancelled && bufferedOrphanTurnIds.size > 0) {
        // cancel 未命中且有 buffered turn: 可能是挂起中的请求 (尚未注册到
        // broker) 被服务端取消 (greptile R13 P1) — 记下 requestId, 对账放行
        // 后 handler 自查回空响应, 不上 UI。requestId 是一次性的 (消费即删),
        // 最坏泄漏 = 一条字符串, 随 session 释放。
        resolvedWhileBufferedRequestIds.add(requestId);
      }
    }

    // ── status 文案: 对齐 claude-code 6 类 chip 文案 ────────────────────────
    // claude-code 由 SDK 直接广播 status 文案 (Generating / Thinking / Compacting / <tool> running / Done);
    // codex 协议没这层 — 必须自己从 item.* lifecycle + thread/status/changed 推断。
    // 实现策略: 每次切换语义化阶段 push 一次, 不在 delta 里 push (会刷成风暴);
    // 由 renderer 显示最新一条, react batch 自然消化中间抖动。
    let lastStatusText = 'Working…';
    let lastUsageRefreshAt = 0;
    let publishedLiveRate = false;

    function pushStatus(text: string): void {
      lastStatusText = text;
      lastUsageRefreshAt = Date.now();
      const usage = liveUsageSnapshot();
      publishedLiveRate = Boolean(usage.tokenSpeed?.streaming && usage.tokenSpeed.rate > 0);
      eventQueue.push({
        type: 'status',
        data: { status: text, ...usage, isRunning: true, ...(manualCompact ? { manualCompact: true } : {}) },
        source: 'codex',
      });
    }

    function maybePushUsageRefresh(): void {
      const now = Date.now();
      // No UI status yet: a refresh would invent a Working… frame and steal the
      // next event from tests / terminal error sequences. Real turns always
      // pushStatus or send() first, which stamps lastUsageRefreshAt.
      if (lastUsageRefreshAt === 0) return;
      if (codexUsageRefreshDue(translatorRt, lastUsageRefreshAt, publishedLiveRate, now)) pushStatus(lastStatusText);
    }

    function pushItemStatus(item: { type?: string; command?: string; tool?: string }): void {
      const text = statusTextForItem(item);
      if (text) pushStatus(text);
    }

    function rejectIfCancelled(sendOpts: SendOptions | undefined, action: string): void {
      if (sendOpts?.signal?.aborted) {
        throw new Error(`Codex ${action} cancelled before acceptance`);
      }
    }

    function rejectClosedOrCancelledSend(sendOpts: SendOptions | undefined, stage: string): boolean {
      rejectIfCancelled(sendOpts, 'send');
      if (!closed) return false;
      log.warn('send called on closed session', { stage });
      if (sendOpts?.throwOnStartFailure || sendOpts?.signal) {
        throw new Error(`Codex send cannot be accepted: session is closed ${stage}`);
      }
      return true;
    }

    function isolateCancelledTurnStart(
      resp: TurnStartResponse | undefined,
      sendOpts: SendOptions | undefined,
      stage: string,
    ): void {
      if (!closed && sendOpts?.signal?.aborted !== true) return;
      abandonBufferedTurns(`send cancelled ${stage}`);
      const staleTurnId = resp?.turn?.id;
      if (!staleTurnId) return;
      terminalErroredTurnIds.add(staleTurnId);
      if (!threadId) return;
      host
        .request(Method.TurnInterrupt, { threadId, turnId: staleTurnId })
        .catch((error: unknown) => {
          log.warn('cancelled turn/start interrupt failed (best-effort)', {
            turnId: staleTurnId,
            stage,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }

    function isLocalAcceptBoundaryError(err: unknown): boolean {
      const text = err instanceof Error ? err.message : String(err);
      return /Codex send (?:cancelled|cannot be accepted)/i.test(text);
    }

    // idle 孤儿判定 (codex R15 P1): 孤儿守卫生效 + 无 RPC 在飞 + 无活跃 turn
    // 时, 未知 id 的事件只可能来自失败 RPC 的孤儿 turn (合法 turn 的 id 都
    // 已知)。与 pending 窗口的 buffer 隔离互补: idle 时没有对账 RPC 在飞,
    // 事件直接按孤儿处理 (立墓碑), 不缓冲。
    const isIdleOrphanTurnId = (turnId: string | null | undefined): turnId is string =>
      Boolean(turnId)
      && turnStartFailedWithoutTurnId
      && !isTurnStartPending
      && currentTurnId === null
      && !completedTurnIds.has(turnId as string)
      && !terminalErroredTurnIds.has(turnId as string);

    /**
     * idle 孤儿落墓碑 —— **同时**补 best-effort interrupt。
     *
     * 为什么必须在这里 interrupt: turnStarted 的孤儿分支显式跳过已落墓碑的 id(它假设"已墓碑
     * = interrupt 已经发过"), 而本函数此前只落墓碑、把 interrupt 留给那个分支。于是
     * item/started 之类的事件**先于**迟到的 turnStarted 到达时, 两边各自以为对方会发 ——
     * 谁都没发, 被 server 接受的那个 turn 在 Stop 已经终态收口 UI 之后继续执行工具
     * (review #844 codex P1)。
     *
     * 恰好一次: isIdleOrphanTurnId 要求 id **不在** terminalErroredTurnIds 里, 而本函数第一件
     * 事就是把它加进去, 所以同一个 turn 只会进来一次。
     *
     * turnCompleted 的 idle 孤儿分支**不用**它: 那个 turn 已经结束, interrupt 是纯浪费的 RPC。
     */
    const tombstoneIdleOrphanTurn = (turnId: string, reason: string): void => {
      terminalErroredTurnIds.add(turnId);
      if (!threadId) return;
      host.request(Method.TurnInterrupt, { threadId, turnId }).catch((e: unknown) => {
        log.warn('idle orphan turn interrupt failed (best-effort)', {
          reason,
          turnId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    };

    const shouldIgnoreStaleTurnEvent =(turnId: string | null | undefined): boolean => {
      if (!turnId) return false;
      if (completedTurnIds.has(turnId)) return true;
      if (terminalErroredTurnIds.has(turnId)) return true;
      // 缓冲隔离中的歧义 turn (codex R9 P2): id 只拦 turnStarted 不够 —
      // 缓冲期间 currentTurnId 为 null, 孤儿 turn 的 item/usage/error 会穿透
      // stale guard 被按当前 pending turn 处理 (旧输出显示在新消息下 / 用量
      // 计错 turn / 孤儿 error 终结合法新 turn, greptile R10 P1)。其事件一律
      // 忽略; 若响应证明合法 (id 一致)  buffer 已清空, 后续事件正常。
      if (bufferedOrphanTurnIds.has(turnId)) return true;
      // idle 孤儿 (codex R15 P1): 立墓碑 + 补 interrupt 并丢弃。interrupt 必须在这里发,
      // 不能像早先那样留给 turnStarted 的孤儿分支 —— 那个分支跳过已落墓碑的 id, 而墓碑正是
      // 这里刚落的; 事件先于迟到的 started 到达时谁都不发, 被接受的 turn 在 UI 已收口之后
      // 继续跑工具 (review #844 codex P1)。
      if (isIdleOrphanTurnId(turnId)) {
        tombstoneIdleOrphanTurn(turnId, 'idle orphan event');
        return true;
      }
      return currentTurnId !== null && turnId !== currentTurnId;
    };

    // buffered turn 的事件入口闸 (greptile R11 P1 + codex R12 P1): 命中缓冲
    // 则把「重进本 handler」的闭包按到达序排进该 turn 的队列, 等对账 —
    // 合法则激活后按序重放 (早期输出不丢, 终态自然收口), 孤儿则整队丢弃。
    // 返回 true = 已入队, 调用方直接 return。重放闭包执行时 buffer 已清空
    // 且 turn 已激活, 重进 handler 会走正常路径, 不会二次入队。
    //
    // 孤儿证据可以比它的 turnStarted 先到 (codex R14 P1): error/item 先到
    // 时 id 尚未入 buffer, 会穿透 stale guard 被按在飞 send 处理 — 孤儿
    // 守卫生效 + 新 RPC 在飞 + 无活跃 turn 时, 未知 id 视同 started 先进
    // buffer 再入队, 等对账。
    /**
     * 缓冲期间**确实产出过模型 / 工具工作**的 turn。
     *
     * 与 bufferedTurnEventQueues 的区别: 队列里什么都有(turn/completed、userMessage echo、
     * tokenUsage、plan 更新…), 拿"队列非空"当产出证据会把一次零产出的容量拒绝误判成
     * "已有产出, 不重投", 结果对用户报硬失败 —— 而这一轮其实什么副作用都没发生
     * (review #844 codex P1)。判据与非缓冲路径统一走 itemRepresentsModelWork。
     */
    const bufferedModelWorkTurnIds = new Set<string>();

    const enqueueIfBufferedTurn = (
      turnId: string | null | undefined,
      replay: () => void,
      opts?: { modelWork?: boolean },
    ): boolean => {
      if (!turnId) return false;
      if (!bufferedOrphanTurnIds.has(turnId)) {
        if (!(turnStartFailedWithoutTurnId && isTurnStartPending && currentTurnId === null)) {
          return false;
        }
        bufferedOrphanTurnIds.add(turnId);
        log.debug('buffering ambiguous turn event (evidence before turnStarted) until turn/start response arrives', {
          turnId,
          threadId,
        });
      }
      const queue = bufferedTurnEventQueues.get(turnId) ?? [];
      queue.push(replay);
      bufferedTurnEventQueues.set(turnId, queue);
      if (opts?.modelWork) bufferedModelWorkTurnIds.add(turnId);
      return true;
    };

    // buffered turn 的 server request (审批/输入) 挂起信号 (codex R12 P1):
    // 归属未定前请求不得上 UI — 用户可能为隐藏的孤儿 turn 批准操作, 而
    // best-effort interrupt 输了竞态时操作会真实执行。每个 buffered id 一组
    // waiter, 对账时 settle: 合法 → true 继续正常流程; 孤儿 / RPC 失败 →
    // false, 调用方返回拒绝响应。挂起窗口 = turn/start RPC 窗口 (最坏
    // 60s), 远小于 daemon 侧审批等待时长。
    const bufferedReconcileWaiters = new Map<string, Array<(valid: boolean) => void>>();
    // 挂起期间到达的 serverRequest/resolved (greptile R13 P1): 请求还没注册
    // 到 broker, cancel 不命中 — 记下 requestId, 对账放行后 handler 自查:
    // 服务端已取消的请求直接回空响应, 不再上 UI 让用户向已结束的请求提交。
    const resolvedWhileBufferedRequestIds = new Set<string>();

    const waitForBufferedTurnReconcile = (turnId: string): Promise<boolean> =>
      new Promise((resolve) => {
        const waiters = bufferedReconcileWaiters.get(turnId) ?? [];
        waiters.push(resolve);
        bufferedReconcileWaiters.set(turnId, waiters);
      });

    const settleBufferedTurnReconcile = (turnId: string, valid: boolean): void => {
      if (!valid) discardPendingSpawnLineage(turnId);
      const waiters = bufferedReconcileWaiters.get(turnId);
      if (!waiters) return;
      bufferedReconcileWaiters.delete(turnId);
      for (const resolve of waiters) resolve(valid);
    };

    // 放弃对账时统一释放 (codex R17 P2): close / cancel 边界直接从 send
    // return、或 session close 时, buffered turn 的挂起请求永远等不到
    // settle — handler 永远悬挂, dispatchServerRequest 永不返回, server
    // 侧请求卡死。所有不走路径对账的退出点都必须调用。
    const abandonBufferedTurns = (reason: string): void => {
      if (bufferedOrphanTurnIds.size === 0 && pendingSpawnLineageByTurn.size === 0) return;
      log.debug('abandoning buffered turns', { reason, turnIds: [...bufferedOrphanTurnIds] });
      for (const bufferedId of bufferedOrphanTurnIds) {
        settleBufferedTurnReconcile(bufferedId, false);
      }
      for (const turnId of pendingSpawnLineageByTurn.keys()) {
        discardPendingSpawnLineage(turnId);
      }
      bufferedOrphanTurnIds.clear();
      bufferedTurnEventQueues.clear();
    };

    // server request 入口闸 (codex R12 P1): true = 放行; false = 拒绝
    // (terminal/completed 墓碑 turn — 批了也没人消费; buffered 孤儿)。
    // buffered 归属未定 → 返回 Promise 挂起到对账再定。非 async 签名是故意的:
    // 同步快速路径不引入 microtask 延迟 — handler 第一行的 broker.track 与
    // 紧随其后的 serverRequest/resolved 存在竞态, 哪怕一跳 await 也会让
    // resolved 抢在 track 之前到达 (测试回归实证)。
    const gateServerRequestTurn = (
      turnId: string | null | undefined,
      requestThreadId: string | null | undefined,
    ): boolean | Promise<boolean> => {
      // AppServerHost only forwards descendant requests after it has verified that
      // requestThreadId belongs to this root subscription. Child turn ids live in a
      // different namespace/state machine, so applying root orphan/tombstone guards
      // here would reject valid child interactions after an unrelated root start
      // failure (and may interrupt the root thread with the child turn id).
      if (requestThreadId && requestThreadId !== threadId) return true;
      if (!turnId) return true;
      if (terminalErroredTurnIds.has(turnId) || completedTurnIds.has(turnId)) return false;
      // idle 孤儿 (greptile R16 P1): 无 RPC 在飞时未知 id 的请求只可能来自
      // 失败 RPC 的孤儿 turn — 直接拒, 不得放行上 UI (用户响应会发往旧
      // turn, interrupt 输掉竞态时操作会真实执行)。与 notification 的
      // idle 孤儿闸同款判定, 立墓碑让后续事件一并拦。
      if (isIdleOrphanTurnId(turnId)) {
        // 同上: 落墓碑的同时补 interrupt。只拒掉审批/输入请求不够 —— 那个 turn 还在 server
        // 上跑, 而 turnStarted 的孤儿分支不会为已落墓碑的 id 补发 (review #844 codex P1)。
        tombstoneIdleOrphanTurn(turnId, 'idle orphan server request');
        return false;
      }
      // 孤儿守卫 + 已有活跃 turn: id ≠ currentTurnId 的请求来自失败 RPC 的
      // 孤儿 (codex R17 P1) — 替换 turn 已被接受后, 孤儿迟到的审批/输入
      // 请求既不是 idle 也不是 buffered, 不得放行上 UI。
      if (turnStartFailedWithoutTurnId && currentTurnId !== null && turnId !== currentTurnId) {
        terminalErroredTurnIds.add(turnId);
        return false;
      }
      if (!bufferedOrphanTurnIds.has(turnId)) {
        // 与 enqueueIfBufferedTurn 同款预缓冲 (codex R15 P1): 孤儿 turn 的
        // server request 同样可以比它的 turnStarted 先到 — id 未入 buffer
        // 时若直接放行, 审批框会为隐藏孤儿 turn 上 UI。守卫生效 + RPC 在飞
        // + 无活跃 turn 时视同 buffered, 挂起到对账。
        if (!(turnStartFailedWithoutTurnId && isTurnStartPending && currentTurnId === null)) {
          return true;
        }
        bufferedOrphanTurnIds.add(turnId);
        log.debug('buffering ambiguous turn server request (evidence before turnStarted) until turn/start response arrives', {
          turnId,
          threadId,
        });
      }
      // 挂起到对账; waiter 恢复前复查墓碑 (codex R13 P2): 对账先 settle(true)
      // 再同步重放队列, 队列里若有终态会把该 turn 当场收口 — waiter 在
      // microtask 里恢复时 turn 已死, 此时再上 UI 就是为一个刚收口的 turn
      // 批审批。微任务时机保证这次复查一定看到重放后的最终状态。
      return waitForBufferedTurnReconcile(turnId).then(
        (valid) => valid && !terminalErroredTurnIds.has(turnId) && !completedTurnIds.has(turnId),
      );
    };

    const collabTerminalItemKey = (
      turnId: string | null | undefined,
      item: unknown,
    ): string | undefined => {
      if (!turnId) return undefined;
      if (!item || typeof item !== 'object') return undefined;
      const candidate = item as { id?: unknown; type?: unknown; status?: unknown };
      if (
        candidate.type !== 'collabAgentToolCall' ||
        (candidate.status !== 'completed' && candidate.status !== 'failed') ||
        typeof candidate.id !== 'string' ||
        candidate.id.length === 0
      ) return undefined;
      return `${turnId}:${candidate.id}`;
    };

    const collabTerminalEventQueue = (turnId: string, background: boolean): AsyncQueue<AgentEvent> =>
      background ? {
        push: (event: AgentEvent) => eventQueue.push({
          ...event,
          turnScope: 'background',
          backgroundTurnStartedAt: turnOriginByTurnId.get(turnId)?.startedAtMs ?? 0,
        }),
        end: () => eventQueue.end(),
        clear: () => eventQueue.clear(),
        get pending() { return eventQueue.pending; },
        [Symbol.asyncIterator]: () => eventQueue[Symbol.asyncIterator](),
      } : eventQueue;

    const collabItemHasRunningAgentState = (item: unknown): boolean => {
      if (!item || typeof item !== 'object') return false;
      const record = item as { type?: unknown; agentsStates?: unknown };
      if (
        record.type !== 'collabAgentToolCall'
        || !record.agentsStates
        || typeof record.agentsStates !== 'object'
      ) return false;
      return Object.values(record.agentsStates as Record<string, unknown>).some((state) => {
        let label: unknown = typeof state === 'string' ? state : undefined;
        if (!label && state && typeof state === 'object') {
          const stateRecord = state as Record<string, unknown>;
          for (const key of ['status', 'state', 'phase']) {
            if (typeof stateRecord[key] === 'string') {
              label = stateRecord[key];
              break;
            }
          }
        }
        return typeof label === 'string'
          && /^(running|in[_-]?progress|started|active)$/i.test(label.trim());
      });
    };

    const stopActiveRolloutPlanFallback = (): void => {
      const stop = stopRolloutPlanFallback;
      stopRolloutPlanFallback = null;
      try { stop?.(); } catch { /* no-op */ }
    };

    const startRolloutPlanFallback = (turnId: string): void => {
      stopActiveRolloutPlanFallback();
      seenRolloutPlanCallIds.clear();

      let stopped = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      let rolloutPath = '';
      let offset = 0;
      let remainder = '';

      const scanText = (text: string, allowFallbackTurnId: boolean): void => {
        const lines = `${remainder}${text}`.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let entry: unknown;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const parsed = extractRolloutUpdatePlanFunctionCallEvent(
            entry,
            allowFallbackTurnId ? turnId : undefined,
            { requireTurnId: true },
          );
          if (!parsed) continue;
          if (parsed.turnId && shouldIgnoreStaleTurnEvent(parsed.turnId)) continue;
          if (parsed.turnId && parsed.turnId !== turnId) continue;
          if (parsed.callId) {
            if (seenRolloutPlanCallIds.has(parsed.callId)) {
              continue;
            }
            seenRolloutPlanCallIds.add(parsed.callId);
          }
          const input = parsed.event.data as { input?: { plan?: unknown } };
          if (parsed.turnId && Array.isArray(input.input?.plan)) {
            latestPlanByTurn.set(
              parsed.turnId,
              input.input.plan as TurnPlanUpdatedNotification['params']['plan'],
            );
          }
          eventQueue.push(parsed.event);
        }
      };

      const poll = async (allowFallbackTurnId: boolean): Promise<void> => {
        if (stopped || !rolloutPath) return;
        let stat: Awaited<ReturnType<typeof fs.stat>>;
        try {
          stat = await fs.stat(rolloutPath);
        } catch {
          return;
        }
        if (stat.size < offset) {
          offset = 0;
          remainder = '';
        }
        if (stat.size === offset) return;

        const length = stat.size - offset;
        const buffer = Buffer.alloc(length);
        let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
        try {
          handle = await fs.open(rolloutPath, 'r');
          const read = await handle.read(buffer, 0, length, offset);
          offset += read.bytesRead;
          scanText(buffer.subarray(0, read.bytesRead).toString('utf8'), allowFallbackTurnId);
        } catch (e) {
          log.debug('rollout plan fallback poll failed', { error: String(e), threadId, turnId });
        } finally {
          try { await handle?.close(); } catch { /* no-op */ }
        }
      };

      stopRolloutPlanFallback = () => {
        if (timer) clearInterval(timer);
        stopped = true;
      };

      void (async () => {
        try {
          rolloutPath = await this.findRolloutPath(threadId, sessionRolloutPath, sessionCodexHome ?? undefined);
        } catch (e) {
          log.debug('rollout plan fallback disabled: rollout path unavailable', {
            error: String(e),
            threadId,
            turnId,
          });
          return;
        }
        if (stopped) return;
        await poll(false);
        if (stopped) return;
        timer = setInterval(() => void poll(true), 500);
      })();
    };

    const flushDeferredTerminalTurnCompletionsIfIdle = (): void => {
      if (isTurnStartPending) return;
      for (const [turnId, params] of Array.from(deferredTerminalTurnCompletions.entries())) {
        if (currentTurnId !== null &&
          (currentTurnId !== turnId || !interactionContinuation?.turnIds.has(turnId))) continue;
        if (!deferredTerminalTurnCompletions.has(turnId)) continue;
        deferredTerminalTurnCompletions.delete(turnId);
        handleTurnCompleted(params);
      }
    };

    const armHttpRecoveryForError = (
      error: { message?: string; additionalDetails?: unknown; codexErrorInfo?: CodexErrorInfo | null } | null | undefined,
    ): string | null => {
      if (opts.remoteHostId || !this.deps.armCodexHttpRecovery) return null;
      const message = typeof error?.message === 'string' ? error.message : '';
      const additionalDetails =
        typeof error?.additionalDetails === 'string' ? error.additionalDetails : null;
      if (!message && !additionalDetails) return null;
      const classifyText = additionalDetails ? `${message}\n${additionalDetails}` : message;
      const tag = codexErrorInfoTag(error?.codexErrorInfo);
      // 远端 compact 密文 400 是 Codex 内部硬失败，HTTP 剥密文跳过 compaction blob，
      // 重投必再 400。不得当推理密文 400 去 arm WS→HTTP recovery。
      // 供应商安全策略拦截同理：保留上游决定，不做传输切换重投。
      if (
        tag === 'cyberPolicy' ||
        tag === 'misalignmentPolicyViolation' ||
        isProviderSafetyRefusalError(message) ||
        (additionalDetails !== null && isProviderSafetyRefusalError(additionalDetails)) ||
        isRemoteCompactEncryptedContentError(classifyText)
      ) {
        return null;
      }
      try {
        return this.deps.armCodexHttpRecovery({
          sessionId: sid,
          threadId,
          message,
          additionalDetails,
        });
      } catch (errorFromHost) {
        log.warn('codex HTTP recovery arming failed; surfacing original error', {
          threadId,
          error: errorFromHost instanceof Error ? errorFromHost.message : String(errorFromHost),
        });
        return null;
      }
    };

    function publishModelRequestRetry(): void {
      eventQueue.push({
        type: 'error', source: 'codex',
        data: { message: 'Retrying the model request…', isTerminal: false, willRetry: true },
      });
    }

    /**
     * Continue one logical send after its authoritative failed terminal. Ordinary HTTP
     * body recovery may replay only zero-output turns. Summary recovery and Rustponses
     * `unsupported_persisted_item_context` (`previous_response_id`) recovery preserve
     * the native history and use empty input after model/tool output, avoiding replay.
     */
    const retryTurnAfterAutomaticRecovery = (deadTurnId: string, reason: string): boolean => {
      const state = overloadRetry;
      if (!state || closed || state.automaticRecoveryAttempted || state.isCancelled()) return false;
      const origin = turnOriginByTurnId.get(deadTurnId);
      if (origin?.sendGen !== state.sendGen) return false;
      const summaryRecovery = reason === SUMMARY_RECOVERY;
      const persistedContextRecovery = reason === UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RECOVERY;
      const hasProducedOutput = producedOutputTurnIds.has(deadTurnId);
      const continueHistory = (summaryRecovery && normalModelWorkTurnIds.has(deadTurnId))
        || (persistedContextRecovery && (hasProducedOutput || state.inputAcceptedInNativeHistory));
      if (!summaryRecovery && !persistedContextRecovery && hasProducedOutput) {
        log.info('codex WS body recovery error after partial output — not auto-retrying', {
          threadId,
          deadTurnId,
          reason,
        });
        return false;
      }
      if (
        persistedContextRecovery
        && hasProducedOutput
        && (activeYieldContinuationClaim() !== null || cellsForCompletedTurn(deadTurnId).length > 0)
      ) {
        log.info('codex persisted-context continuation skipped while yield continuation is pending', {
          threadId,
          deadTurnId,
          reason,
        });
        return false;
      }
      if (
        inFlightStarts.size > 0 ||
        state.timer !== null ||
        state.inFlight ||
        state.deferredCapacityFailure !== null
      ) {
        log.warn('codex WS body recovery retry skipped because another retry/start is pending', {
          threadId,
          deadTurnId,
          reason,
          inFlightStarts: inFlightStarts.size,
        });
        return false;
      }

      state.automaticRecoveryAttempted = true;
      terminalErroredTurnIds.add(deadTurnId);
      dismissPendingUserInputForTurn(deadTurnId, 'turn_failed');
      clearActiveToolContextsForTurn(deadTurnId);
      stopActiveRolloutPlanFallback();
      isTurnInFlight = false;
      if (currentTurnId === deadTurnId) currentTurnId = null;
      if (
        codexPermissionStrictnessRank(state.launchedPermissionMode)
        < codexPermissionStrictnessRank(mutablePermissionMode)
      ) {
        pendingTightenInterrupt = true;
      }
      log.info('codex automatic recovery — continuing the current task', {
        threadId,
        deadTurnId,
        reason,
      });

      state.inFlight = true;
      publishModelRequestRetry();
      void (async () => {
        if (summaryRecovery) {
          const previousProvider = threadModelProvider;
          const previousWebSocket = threadUsesWebSocket;
          const previousThread = threadId;
          threadModelProvider = localSummaryProvider!;
          threadUsesWebSocket = false;
          // unsubscribe retains a loaded Codex 0.153 thread for 30 minutes;
          // resume would ignore provider overrides. Native fork preserves its
          // full history in a fresh runtime while Cindy keeps this business task.
          try {
            await replaceThreadWithCurrentProfile(undefined, true);
          } catch (error) {
            if (threadId === previousThread) {
              threadModelProvider = previousProvider;
              threadUsesWebSocket = previousWebSocket;
              // A failed fork must not leave the next send on the summary
              // process while this handle still points at the original thread.
              await host.selectModelProvider?.(previousProvider);
            }
            throw error;
          }
          if (closed || overloadRetry !== state || state.isCancelled()) {
            if (overloadRetry === state) settleCancelledOverloadRetry(state, 'cancelled during summary recovery');
            return;
          }
        }
        await state.retry(continueHistory);
      })().catch((retryError) => {
        if (closed || overloadRetry !== state || state.isCancelled()) {
          log.info('codex HTTP recovery retry rejected after cancellation — not surfacing', {
            threadId,
            reason,
            error: retryError instanceof Error ? retryError.message : String(retryError),
          });
          return;
        }
        log.error('codex automatic recovery failed', {
          threadId,
          reason,
          error: retryError instanceof Error ? retryError.message : String(retryError),
        });
        quarantineTurnsAfterStartFailure('HTTP recovery turn/start retry failed', {
          ownsSession: sendGeneration === state.sendGen,
        });
        discardOverloadRetry('HTTP recovery retry failed');
        eventQueue.push({
          type: 'error',
          data: {
            message: `Codex automatic recovery failed: ${String(retryError)}`,
            isTerminal: true,
          },
          source: 'codex',
        });
        eventQueue.push({
          type: 'status',
          data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
          source: 'codex',
        });
      });
      return true;
    };

    /**
     * 记录本 logical send 的一次 HTTP recovery 意图。
     *
     * `error` notification 只负责登记并保持 UI running；真正重投只由权威的
     * turn/completed 驱动。这样无论 error / completed / turn-start response
     * 如何乱序，都只有一个执行入口。
     */
    const canRecoverRemoteCompaction = (deadTurnId: string, error: { message?: string; additionalDetails?: unknown; codexErrorInfo?: CodexErrorInfo | null } | null | undefined): boolean => {
      if (!localSummaryProvider || !threadModelProvider || !hostUsesCodexProxy || threadModelProvider === localSummaryProvider) return false;
      if (threadModelProvider !== host.getCindyRemoteCompactionProviderId?.()
        && threadModelProvider !== host.getRemoteCompactionProviderId?.()) return false;
      if (!compactingTurnIds.has(deadTurnId)) return false;
      // In-memory exec continuations cannot be moved to another native thread.
      if (activeYieldContinuationClaim() || cellsForCompletedTurn(deadTurnId).length > 0) return false;
      // The provider transition replaces this task's process. Keep running
      // native children alive instead of interrupting them for an automatic retry.
      if (subagentLiveCards.hasRunning) return false;
      const text = `${error?.message ?? ''}\n${typeof error?.additionalDetails === 'string' ? error.additionalDetails : ''}`;
      const signals = extractNonSecretErrorSignals(text);
      // A compact endpoint can exhaust its own retries while ordinary generation works.
      // Try the same model/account summary once; explicit exhausted quota stays terminal.
      const compactRateLimit = isTerminalRateLimitRetryExhaustion(text, signals.errorStatus, error?.codexErrorInfo);
      const tag = codexErrorInfoTag(error?.codexErrorInfo);
      if (
        tag === 'usageLimitExceeded' ||
        tag === 'sessionBudgetExceeded' ||
        tag === 'unauthorized' ||
        tag === 'cyberPolicy' ||
        tag === 'misalignmentPolicyViolation'
      ) {
        return false;
      }
      const rawErrMsg = typeof error?.message === 'string' ? error.message : '';
      const rawErrDetails = typeof error?.additionalDetails === 'string' ? error.additionalDetails : '';
      if (
        isProviderSafetyRefusalError(rawErrMsg) ||
        isProviderSafetyRefusalError(rawErrDetails) ||
        /\b(?:content_policy_violation|request_too_large)\b/i.test(text)
      ) {
        return false;
      }
      // Preserve the existing capacity backoff and SDK-owned overload handling.
      if (parseOverloadError(text, signals.errorStatus, tag)) return false;
      // A terminal turn alone does not prove an upstream compact request failed:
      // transport loss/timeouts can leave its result unknown. Accept explicit
      // endpoint rejection/failure responses (including the observed 502/503),
      // plus the existing exhausted-429 case; never infer success from exclusions.
      const info = error?.codexErrorInfo;
      // The shared redaction helper deliberately extracts only auth/rate-limit
      // statuses. Parse Codex's explicit HTTP failure wording locally as well.
      const explicitStatuses = Array.from(text.matchAll(/\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*(?::\s*)?(\d{3})\b/gi), match => Number(match[1]));
      // A status field describes the upstream result; the wrapper's code does
      // not. Use the shared signal extractor's boundaries, without limiting
      // contextual statuses to its auth/rate-limit subset.
      const contextualStatuses = Array.from(text.matchAll(/(?:^|[\s,{;])["']?(?:status(?:[-_ ]?code)?|http(?:[-_ ]?status)?)["']?\s*(?:[:=]\s*)?["']?(\d{3})["']?(?=$|[\s,;:}\]])/gi), match => Number(match[1]));
      // Numeric code fields and rejection phrases can carry an upstream status.
      // Collect every value for vetoes without adding new recovery formats.
      const embeddedStatuses = [
        ...Array.from(text.matchAll(/(?:^|[\s,{;])["']?code["']?\s*(?:[:=]\s*)?["']?(\d{3})["']?(?=$|[\s,;:}\]])/gi), match => Number(match[1])),
        ...Array.from(text.matchAll(/\brequest\s+rejected\s*\(\s*(\d{3})\s*\)/gi), match => Number(match[1])),
      ];
      // LiteLLM can carry the rejection only in its provider code or JSON code
      // field. Keep explicit HTTP/auth/rate-limit statuses authoritative.
      // A missing model cannot be repaired by summarizing with that same model.
      if (/\b(?:invalid model name|model_not_found)\b|\bmodel\b[^\n]{0,80}\b(?:not.{0,4}(?:found|exist)|does not exist)\b/i.test(text)) return false;
      const liteLlmBadRequest = /\bcode\s*:\s*provider_invalid_request\s*\/\s*400\b|"code"\s*:\s*"400"/i.test(text);
      const textStatus = explicitStatuses[0] ?? signals.errorStatus ?? contextualStatuses[0] ?? (liteLlmBadRequest ? 400 : undefined);
      // All HTTP-bearing wire variants carry the authoritative status, as in
      // the existing classifier; retry exhaustion is not necessarily a 429.
      const httpInfo: { httpStatusCode?: number | null } | undefined =
        info && typeof info === 'object' && (tag === 'httpConnectionFailed'
          || tag === 'responseStreamConnectionFailed' || tag === 'responseStreamDisconnected'
          || tag === 'responseTooManyFailedAttempts') ? Object.values(info)[0] : undefined;
      const httpStatus = httpInfo?.httpStatusCode ?? textStatus;
      const rejectionStatuses = [400, 404, 405, 422, 500, 501, 502, 503];
      const rejectedRequest = rejectionStatuses.includes(httpStatus ?? 0);
      // An outer rejection cannot hide a later disallowed upstream status.
      const responseStatuses = [...explicitStatuses, ...contextualStatuses, ...embeddedStatuses, httpStatus]
        .filter((status): status is number => status !== undefined);
      const disallowedStatus = responseStatuses.some(status => !rejectionStatuses.includes(status)
        && !(status === 429 && compactRateLimit));
      // Match the existing provider quota contract: an outer 400 must not hide
      // a contextual upstream payment status. Bare numbers are not statuses.
      const paymentRequired = /(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}402\b|\(\s*402\s*\)|\b402\s+payment\s+required\b)/i.test(text);
      // As with the shared signal extractor, require a field/phrase boundary:
      // a forbidden upstream status must beat the wrapper's bad-request code.
      const forbiddenResponse = /(?:^|[\s,{;])["']?(?:status(?:[-_ ]?code)?|http(?:[-_ ]?status)?|code)["']?\s*(?:[:=]\s*)?["']?403["']?(?=$|[\s,;:}\]])|\brequest\s+rejected\s*\(\s*403\s*\)/i.test(text);
      // A compact rejection is a provider failure, not a tool error. Preserve
      // the existing provider auth markers without widening the translator.
      const authenticationFailure = /invalid.{0,10}(api.?key|token)|authentication_error|unauthorized|\bpermission_error\b|api key not valid|令牌|鉴权失败/i.test(text);
      // Billing depletion is terminal even when no generic quota marker exists.
      const billingDepletion = /\b(?:insufficient_quota|billing_error|credit(?:s| balance)?\s+(?:depleted|exhausted|too low))\b/i.test(text);
      // A standard rate-limit type alone does not prove daemon retries ended.
      const unexhaustedRateLimit = !compactRateLimit && /\brate_limit_error\b/i.test(text);
      const uncertainTransport = tag === 'responseStreamDisconnected' || tag === 'responseStreamConnectionFailed'
        || /\bconnection_error\b/i.test(text)
        || parseReconnectAttemptMessage(text) !== null
        // Only the shared classifier's transport markers apply here; explicit
        // 502/503 responses remain eligible for the existing summary fallback.
        || /\b(?:EPIPE|AggregateError)\b|upstream unreachable|fetch failed|socket hang up|stream ended before a terminal|Connection error|upstream stream error|Gateway Time-?out/i.test(text)
        || responseStatuses.some(status => status === 408 || status === 504)
        // Preserve the provider classifier's network/timeout code contract.
        || /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ETIMEDOUT|ABORT_ERR|TimeoutError|AbortError)\b/i.test(text)
        || /timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|connection reset|network error|stream disconnected/i.test(text);
      return !uncertainTransport
        && !disallowedStatus
        && !isAuthRelatedErrorMessage(text)
        && !authenticationFailure
        && !matchesDeterministicUsageExhaustionText(text)
        && !billingDepletion
        && !unexhaustedRateLimit
        && !paymentRequired
        && !forbiddenResponse
        && ((rejectedRequest && !signals.usageLimit) || compactRateLimit)
        && !isRemoteCompactEncryptedContentError(text);
    };

    const recordAutomaticRecoveryIntent = (
      deadTurnId: string,
      error: { message?: string; additionalDetails?: unknown; codexErrorInfo?: CodexErrorInfo | null } | null | undefined,
      downshiftRejection?: CodexDownshiftModelRejection,
    ): boolean => {
      if (isCodexAccessRejectedError(error, downshiftRejection)) return false;
      const state = overloadRetry;
      const summaryRecovery = canRecoverRemoteCompaction(deadTurnId, error);
      const hasProducedOutput = producedOutputTurnIds.has(deadTurnId);
      const persistedContextRecovery = !summaryRecovery
        && isUnsupportedPersistedItemContextError(error)
        && (!hasProducedOutput
          || (activeYieldContinuationClaim() === null && cellsForCompletedTurn(deadTurnId).length === 0));
      if (
        !deadTurnId
        || !state
        || closed
        || state.automaticRecoveryAttempted
        || state.isCancelled()
        || state.timer !== null
        || state.deferredCapacityFailure !== null
        || (!summaryRecovery && !persistedContextRecovery && hasProducedOutput)
      ) {
        return false;
      }
      if (state.pendingAutomaticRecovery) {
        return state.pendingAutomaticRecovery.deadTurnId === deadTurnId;
      }

      const origin = turnOriginByTurnId.get(deadTurnId);
      const [startSeq, start] =
        inFlightStarts.size === 1
          ? Array.from(inFlightStarts.entries())[0] ?? []
          : [];
      const ownedByCurrentSend = origin?.sendGen === state.sendGen;
      const ownedBySolePendingStart =
        origin === undefined
        && (currentTurnId === null || currentTurnId === deadTurnId)
        && startSeq !== undefined
        && start?.sendGen === state.sendGen
        && !start.quarantined
        && !start.terminalSettled;
      if (!ownedByCurrentSend && !ownedBySolePendingStart) {
        return false;
      }

      const reason = summaryRecovery ? SUMMARY_RECOVERY : armHttpRecoveryForError(error);
      if (!reason) return false;
      if (hasProducedOutput && !summaryRecovery && reason !== UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RECOVERY) {
        return false;
      }
      state.pendingAutomaticRecovery = {
        deadTurnId,
        reason,
      };
      log.info('codex WS body recovery recorded; waiting for turn/completed', {
        threadId,
        deadTurnId,
        reason,
        startSeq: startSeq ?? null,
      });
      return true;
    };

    /**
     * 计划模式下拦截 plan item (proposed plan / <proposed_plan> 块): 记录最新文本,
     * 不进 translator —— 计划内容由 turn 结束后的 plan_review 卡片呈现, 不再渲染
     * update_plan 工具行 (避免同一份计划在聊天里出现两次)。
     * 非计划模式不拦截; 普通 Codex turn 也可能产生原生 plan item。
     */
    function interceptProposedPlanItem(turnId: string, item: unknown): boolean {
      if (!currentTurnPlanModeActive) return false;
      const candidate = item as {
        id?: unknown;
        type?: unknown;
        text?: unknown;
      } | null | undefined;
      if (!candidate || candidate.type !== 'plan') return false;
      if (typeof candidate.text === 'string') proposedPlanText = candidate.text;
      return true;
    }

    function handleTurnCompleted(params: TurnCompletedParams): void {
      const turn = params.turn;
      if (reconnectStallCleanupTurnId === turn.id) {
        // Retain the authoritative terminal and its reply until the interrupt
        // handshake settles; do not consume data needed by normal completion.
        reconnectStallDeferredTurnCompletion ??= params;
        log.debug('deferring reconnect-stall turn completion until interrupt settles', {
          threadId,
          turnId: turn.id,
        });
        return;
      }
      const assistantReply = assistantReplyByTurn.get(turn.id);
      assistantReplyByTurn.delete(turn.id);
      const finalAssistantText = assistantReply?.finalText ?? assistantReply?.lastText ?? '';
      turnInterruptOrigins.delete(turn.id);
      if (reconnectStallTurnId === turn.id) clearReconnectStall();
      const downshiftRejection = previousCompactionModelRejection(params.threadId, turn.id);
      let recoveryState = overloadRetry;
      let pendingRecovery =
        recoveryState?.pendingAutomaticRecovery?.deadTurnId === turn.id
          ? recoveryState.pendingAutomaticRecovery
          : null;
      const rejectedSummaryRecovery = pendingRecovery?.reason === SUMMARY_RECOVERY
        && !!turn.error && !canRecoverRemoteCompaction(turn.id, turn.error);
      if (recoveryState && pendingRecovery
        && (isCodexAccessRejectedError(turn.error, downshiftRejection) || rejectedSummaryRecovery)) {
        // The authoritative error can refine a preliminary rejection into an
        // exhausted account or another failure that must not trigger a summary.
        recoveryState.pendingAutomaticRecovery = null;
        pendingRecovery = null;
      }
      if (
        turn.status === 'failed'
        && (!terminalErroredTurnIds.has(turn.id) || pendingRecovery)
      ) {
        if (!pendingRecovery && !rejectedSummaryRecovery && turn.error && recordAutomaticRecoveryIntent(turn.id, turn.error, downshiftRejection)) {
          recoveryState = overloadRetry;
          pendingRecovery =
            recoveryState?.pendingAutomaticRecovery?.deadTurnId === turn.id
              ? recoveryState.pendingAutomaticRecovery
              : null;
        }
        if (recoveryState && pendingRecovery) {
          if (inFlightStarts.size > 0) {
            const [start] = inFlightStarts.values();
            if (
              inFlightStarts.size === 1
              && start?.sendGen === recoveryState.sendGen
              && (currentTurnId === null || currentTurnId === turn.id)
            ) {
              // 权威 completed 已到、但对应 start RPC 仍未 settle。复用既有终态缓冲，
              // 等响应建立 turn 归属后再由 completed 这一唯一入口重进并执行重投。
              turnsCompletedBeforeStartResp.add(turn.id);
              terminalErroredTurnIds.add(turn.id);
              dismissPendingUserInputForTurn(turn.id, 'turn_failed');
              clearActiveToolContextsForTurn(turn.id);
              stopActiveRolloutPlanFallback();
              isTurnInFlight = false;
              if (currentTurnId === turn.id) currentTurnId = null;
              deferredTerminalTurnCompletions.set(turn.id, params);
              return;
            }
          }

          recoveryState.pendingAutomaticRecovery = null;
          if (retryTurnAfterAutomaticRecovery(turn.id, pendingRecovery.reason)) {
            // Settle old-turn accounting behind its tombstone without ending the logical send.
            handleTurnCompleted(params);
            return;
          }
          // 已登记但归属后来未能坐实时，恢复原终态处理；不能吞掉失败让 UI 悬空。
          terminalErroredTurnIds.delete(turn.id);
          log.warn('codex HTTP recovery intent could not be executed; surfacing turn failure', {
            threadId,
            deadTurnId: turn.id,
            reason: pendingRecovery.reason,
          });
        }
      }
      if (pendingRecovery && recoveryState?.pendingAutomaticRecovery?.deadTurnId === turn.id) {
        // 极端协议形状：先报可恢复 terminal error，最终 turn 却不是 failed。
        // 以权威 completed 为准，取消本次恢复意图并正常收口。
        recoveryState.pendingAutomaticRecovery = null;
        terminalErroredTurnIds.delete(turn.id);
      }
      if (interactionContinuation && !interactionContinuation.turnIds.has(turn.id) && isTurnStartPending) {
        // A continuation may complete before started/start response identifies
        // it. Reuse the terminal buffer; do not tombstone an unowned result.
        deferredTerminalTurnCompletions.set(turn.id, params);
        return;
      }
      // turn/start RPC 响应未回时就收到终态 → 记墓碑, 阻止稍后到达的
      // handleTurnStartResp / 乱序 turnStarted 把已终结的 turn 重新置活。
      if (isTurnStartPending) turnsCompletedBeforeStartResp.add(turn.id);
      const isTerminalErroredTurn = terminalErroredTurnIds.has(turn.id);
      if (isTerminalErroredTurn && isTurnStartPending && currentTurnId !== turn.id) {
        deferredTerminalTurnCompletions.set(turn.id, params);
        return;
      }
      // turn/completed 可能重复投递。只允许第一次进入 usage / UI / done 收口;
      // 同一个墓碑也负责拦截该 turn 随后迟到的 item / reasoning / started 事件。
      if (completedTurnIds.has(turn.id)) return;
      completedTurnIds.add(turn.id);
      asyncQuestionItemsByTurn.delete(turn.id);
      compactingTurnIds.delete(turn.id);
      normalModelWorkTurnIds.delete(turn.id);
      completedSummaryRecoveryTurnIds.delete(turn.id);
      // A controlled MCP request may already be waiting for a steer ACK. The
      // completed tombstone is authoritative, so release it immediately to
      // decline instead of waiting for the local ACK timeout.
      abandonPendingCapabilitySteersForTurn(turn.id);
      const completedCapabilitySelectionText =
        capabilitySelectionTextByTurnId.get(turn.id) ?? '';
      capabilitySelectionTextByTurnId.delete(turn.id);
      if (currentTurnId === turn.id || currentTurnId === null) {
        capabilitySelectionTextByThreadId.delete(threadId);
      }
      const suppressTerminalUi = terminalErroredTurnIds.has(turn.id);
      deferredTerminalTurnCompletions.delete(turn.id);
      if (currentTurnId === turn.id || currentTurnId === null) {
        stopActiveRolloutPlanFallback();
      }
      if (interactionContinuation && !interactionContinuation.turnIds.has(turn.id)) {
        latestPlanByTurn.delete(turn.id);
        flushDeferredTerminalTurnCompletionsIfIdle();
        return;
      }
      if (turn.status === 'completed') {
        detachPendingAskUserForSuccessfulTurn(turn.id);
      } else {
        cancelInteractionContinuation(`turn_${turn.status}`);
        dismissPendingUserInputForTurn(turn.id, `turn_${turn.status}`);
        yieldedExecCellsByTurnId.delete(turn.id);
        const claim = activeYieldContinuationClaim();
        if (claim && claimOwnsTurn(claim, turn.id)) {
          cancelActiveYieldContinuation(`turn_${turn.status}`);
        }
      }
      clearActiveToolContextsForTurn(turn.id);
      const overlapsActiveTurn = currentTurnId !== null && currentTurnId !== turn.id;
      if (overlapsActiveTurn) {
        // A late terminal from an older root turn may overlap a newer active
        // turn. Keep its tombstone/bookkeeping above, but never settle the
        // newer turn's usage, generation, retry episode, or product boundary.
        latestPlanByTurn.delete(turn.id);
        flushDeferredTerminalTurnCompletionsIfIdle();
        return;
      }
      const activeYieldClaim = activeYieldContinuationClaim();
      if (activeYieldClaim && !claimOwnsTurn(activeYieldClaim, turn.id)) {
        // Foreign terminals must not settle the live continuation's usage,
        // generation timing, claim, or product Done. Tombstone the foreign
        // turn above, then leave the owned continuation untouched.
        latestPlanByTurn.delete(turn.id);
        flushDeferredTerminalTurnCompletionsIfIdle();
        return;
      }
      const completedTurnWasPlanMode = currentTurnPlanModeActive;
      if (currentTurnId === turn.id || currentTurnId === null) {
        isTurnInFlight = false;
        currentTurnId = null;
        currentTurnPlanModeActive = false;
        // 收 idle 表只在**当前** turn 真正结束时做:放在上面的重叠早退之前会把
        // 仍在跑的活跃 turn 的表一并清掉,而它若正好卡住(无事件可再 arm),watchdog
        // 就永久失效了。
        resetUpstreamIdleForTurnEnd();
      }
      const lastSnap = usageTracker.snapshot();
      // turn 桶快照 — endTurn 会清掉 turn 桶, 必须在调用前先取出来
      const preTurnEndCacheStats = usageTracker.getCacheStats();
      // 真实 per-turn 用量 (tokenUsage/updated 逐次累加的 turn 桶) — done 事件的
      // usage 用它, 不用 contextTokens 降级值 (那是整个上下文快照, 不是本 turn 增量)。
      // 必须在 endTurn 之前取: endTurn 会用降级 aggregate 覆盖后 reset。
      const realTurnUsage = usageTracker.getTurnUsage();
      const realTurnUsageSegments = usageTracker.getTurnUsageSegments();
      finalizeCodexGenerationTurn(translatorRt, turn.id);
      translatorRt.tokenSpeed.stop();
      // Display only: lets the finished message show the chart the turn ran with.
      const codexGenerationTrace = translatorRt.generationTimingReliable
        ? translatorRt.tokenSpeed.trace() : undefined;
      const generationDurationMs = translatorRt.generationSegmentComplete
        ? codexGenerationDurationMs(translatorRt) : undefined;
      // The desktop can host several app-servers with different credentials at
      // once. Preserve this runtime's dispatch context when settling its usage.
      const codexDoneUsage = {
        ...(!opts.remoteHostId ? { execution: {
          ...(turnOriginByTurnId.get(turn.id)?.usageRoute ?? activeUsageRoute()),
          model: turnOriginByTurnId.get(turn.id)?.model ?? activeTurnModel,
        } } : {}),
        promptTokens: realTurnUsage.input,
        completionTokens: realTurnUsage.output,
        reasoningTokens: realTurnUsageSegments.reduce(
          (sum, segment) => sum + (segment.reasoningTokens ?? 0),
          0,
        ),
        cachedTokens: realTurnUsage.cacheRead,
        cacheCreationTokens: realTurnUsage.cacheCreate,
        segments: realTurnUsageSegments,
        // With usage, exclude post-output finalization. Without usage, retain
        // the measured duration metadata (zero output cannot produce a rate).
        ...(generationDurationMs !== undefined ? {
          durationMs: realTurnUsage.output > 0
            ? translatorRt.generationOutputDurationMs || undefined
            : generationDurationMs,
        } : {}),
        ...(typeof turn.durationMs === 'number' && Number.isFinite(turn.durationMs)
          ? { turnDurationMs: turn.durationMs }
          : {}),
        ...(codexGenerationTrace ? { generationTrace: codexGenerationTrace } : {}),
      };
      const unsettledBeforeEndTurn = realTurnUsageSegments.filter(
        (segment) => !segment.id || !settledTurnSegmentIds.has(segment.id),
      );
      usageTracker.endTurn({
        inputTokens: lastSnap.contextTokens ?? 0,
        outputTokens: 0,
      });
      settledTurnSegmentIds.clear();

      const endSnap = usageTracker.snapshot();
      const sessionCacheStats = usageTracker.getCacheStats().session;
      const formatBucket = (b: typeof preTurnEndCacheStats.turn) => ({
        hitRate: b.hitRate === null ? 'n/a' : `${(b.hitRate * 100).toFixed(1)}%`,
        read: b.read,
        create: b.create,
        uncached: b.uncachedInput,
        apiCalls: b.apiCalls,
      });
      log.debug('SDK ◀ turn end', {
        turnId: turn.id,
        status: turn.status,
        startedAt: turn.startedAt ?? null,
        completedAt: turn.completedAt ?? null,
        durationMs: turn.durationMs ?? null,
        serviceTier: serviceTierState.value ?? null,
        fastMode: fastModeFromServiceTier(serviceTierState.value),
        // 本 turn 增量 (来自最近一次 thread/tokenUsage/updated 的 last)
        inputTokens: lastTurnTokenUsage?.inputTokens ?? null,
        cachedInputTokens: lastTurnTokenUsage?.cachedInputTokens ?? null,
        outputTokens: lastTurnTokenUsage?.outputTokens ?? null,
        reasoningOutputTokens: lastTurnTokenUsage?.reasoningOutputTokens ?? null,
        contextWindow: lastModelContextWindow,
        cumulative: endSnap,
        // cache 命中率 — 排查第三方 proxy 透传问题用,
        // 公式与代码见 UsageTracker.getCacheStats() 注释。
        cacheStats: {
          turn: formatBucket(preTurnEndCacheStats.turn),
          session: formatBucket(sessionCacheStats),
        },
      });

      if (suppressTerminalUi) {
        if (unsettledBeforeEndTurn.length > 0) {
          emitCodexUsageReceipt(
            unsettledBeforeEndTurn,
            turnOriginByTurnId.get(turn.id)?.model ?? activeTurnModel ?? mutableModel,
            turn.id,
            false,
          );
        }
        latestPlanByTurn.delete(turn.id);
        flushDeferredTerminalTurnCompletionsIfIdle();
        return;
      }
      // 收口前的归属校验。本函数对**不是当前活跃 turn** 的终态一律按"收口当前这一轮"处理
      // (既有行为: currentTurnId 为 null 时走 emit done, 非 null 时也照样推 error + done,
      // 只是不动活跃态), 而挂起 / 延后 / 在飞的重投恰好活在这些窗口里: 被 Stop 的旧 turn 的
      // 迟到 completed 于是既把新一轮报成失败, 又顺手撤销它的重投 —— 那一轮白白丢掉自动
      // 重试, 要用户手动重发(review #844 greptile P1)。
      //
      // 判据**只看归属, 不看有没有活跃 turn**: 早先版本多要求 currentTurnId === null, 于是
      // "重投 RPC 在飞 + 它的 turnStarted 已先到"这种状态(活跃 turn 存在且重投仍挂着)整段
      // 绕过校验, 同一个 bug 换个时序照样成立(review #844 greptile P1)。
      // 归属未知(拿不到 origin)同样算不属于 —— 未知的一律不许替它收口。
      if (overloadRetryPending()) {
        const origin = turnOriginByTurnId.get(turn.id);
        if (origin?.sendGen !== overloadRetry?.sendGen) {
          log.info('ignoring a foreign turn terminal state while an overload retry is pending', {
            turnId: turn.id,
            status: turn.status,
            activeTurnId: currentTurnId,
            turnSendGen: origin?.sendGen ?? null,
            retrySendGen: overloadRetry?.sendGen ?? null,
            threadId,
          });
          if (unsettledBeforeEndTurn.length > 0) {
            emitCodexUsageReceipt(
              unsettledBeforeEndTurn,
              turnOriginByTurnId.get(turn.id)?.model ?? activeTurnModel ?? mutableModel,
              turn.id,
              false,
            );
          }
          latestPlanByTurn.delete(turn.id);
          flushDeferredTerminalTurnCompletionsIfIdle();
          return;
        }
      }
      // 到这里 = 这个 turn 的终态**要出 UI**, 逻辑 send 就此收口。墓碑压掉的那条路在上面
      // 已经 return, 所以退避中的正常重投(死 turn 恒有墓碑)不会被误撤。
      revokeOverloadRetryOnTerminalSettle(`turn_${turn.status}`);
      const assistantAttemptFailure = finishCodexSamplingTurn(
        translatorRt, params.threadId, turn.id, turn.status, turn.error,
      );

      if (turn.status === 'failed' || turn.status === 'interrupted') {
        // 失败 / 中断的 plan turn 不发审批 — 半截计划没有审批意义, 循环就此结束。
        proposedPlanText = null;
        planCycleActive = false;
        currentTurnPlanModeActive = false;
        if (turn.error?.message) {
          const classified = classifyCodexError(turn.error, downshiftRejection);
          eventQueue.push({
            type: 'error',
            data: {
              ...classified.data,
              ...(assistantAttemptFailure ? { assistantAttemptFailure } : {}),
              isTerminal: true,
            },
            source: 'codex',
          });
          if (turn.status === 'failed' && recordRejectedContext(classified.reason, classified.message)) {
            eventQueue.push({ type: 'status', data: { status: 'Done', ...liveUsageSnapshot(), isRunning: false }, source: 'codex' });
          }
        } else if (turn.status === 'failed') {
          // failed turn 缺 error detail 时也必须推 terminal error —— 否则 renderer
          // 的 state.error 不置位, running→stopped 的通知链路把这次失败当正常完成
          // (桌面/飞书通知显示"已完成")。序列与上面"有 message"的分支同构(error→done)。
          // reason 是稳定 key, renderer 按它走 i18n 文案(规则 18); message 仅作
          // 非 renderer 消费方(IM/orca)的兜底。interrupted(用户主动停)不算失败, 不补。
          eventQueue.push({
            type: 'error',
            data: {
              message: '任务执行失败（模型未返回错误详情）。',
              isTerminal: true,
              reason: 'turn-failed',
              ...(assistantAttemptFailure ? { assistantAttemptFailure } : {}),
            },
            source: 'codex',
          });
        }
        eventQueue.push({
          type: 'done',
          data: {
            type: 'codex/event/task_complete',
            cancelled: turn.status === 'interrupted',
            ...(assistantAttemptFailure ? { assistantAttemptFailure } : {}),
            usage: codexDoneUsage,
            requestUsage: usageTracker.getRequestMetering(),
            raw: turn,
          },
          source: 'codex',
        });
        latestPlanByTurn.delete(turn.id);
        flushDeferredTerminalTurnCompletionsIfIdle();
        return;
      }

      const existingYieldClaim = activeYieldContinuationClaim();
      const yieldedCells = cellsForCompletedTurn(turn.id);
      yieldedExecCellsByTurnId.delete(turn.id);
      let yieldClaim: YieldContinuationClaim | null = null;
      let suppressSuccessfulYieldBoundary = false;
      if (existingYieldClaim?.state === 'awaiting') {
        yieldClaim = existingYieldClaim;
        if (yieldedCells.length > 0) {
          yieldClaim.cells = dedupeCells([...yieldClaim.cells, ...yieldedCells]);
        }
        if (!yieldClaim.capabilitySelectionText && completedCapabilitySelectionText) {
          yieldClaim.capabilitySelectionText = completedCapabilitySelectionText;
        }
        if (!yieldClaim.autoReviewIntent && currentAutoReviewIntent) {
          yieldClaim.autoReviewIntent = currentAutoReviewIntent;
        }
      } else if (existingYieldClaim?.state === 'active') {
        existingYieldClaim.settled = true;
        activeYieldContinuationId = null;
        yieldContinuationInFlight = false;
        releaseSettledYieldContinuationClaim(existingYieldClaim);
        const outstandingCells = dedupeCells([
          ...existingYieldClaim.cells,
          ...yieldedCells,
        ]).filter((cell) => !existingYieldClaim.settledCellIds.has(cell.cellId));
        const retryCount = existingYieldClaim.retryCount + 1;
        if (outstandingCells.length === 0) {
          // Continuation waited the claimed cell(s) to completion. This is the
          // product terminal, not a lost handle.
          flushYieldContinuationIdleWaiters();
        } else if (yieldedCells.length === 0 || retryCount >= YIELD_CONTINUATION_MAX_ATTEMPTS) {
          emitYieldContinuationIncomplete(
            outstandingCells,
            yieldedCells.length === 0 ? 'empty_completion' : 'retry_exhausted',
          );
          suppressSuccessfulYieldBoundary = true;
        } else {
          yieldClaim = mintYieldContinuationClaim(outstandingCells, turn.id, retryCount);
          yieldClaim.permissionPolicy = existingYieldClaim.permissionPolicy;
          yieldClaim.capabilitySelectionText = existingYieldClaim.capabilitySelectionText;
          yieldClaim.autoReviewIntent = existingYieldClaim.autoReviewIntent;
          yieldClaim.deferredPlanText = existingYieldClaim.deferredPlanText;
          yieldClaim.deferredPlanTurnId = existingYieldClaim.deferredPlanTurnId;
          yieldClaim.deferredPlanCapabilitySelectionText =
            existingYieldClaim.deferredPlanCapabilitySelectionText;
        }
      } else if (yieldedCells.length > 0) {
        yieldClaim = mintYieldContinuationClaim(yieldedCells, turn.id, 0);
        // turn/completed already deleted the origin turn's selection map. Use the
        // snapshot taken before that delete, plus the still-live review intent.
        yieldClaim.capabilitySelectionText = completedCapabilitySelectionText;
        yieldClaim.autoReviewIntent = currentAutoReviewIntent;
      }
      if (!suppressSuccessfulYieldBoundary && yieldClaim?.state !== 'awaiting') {
        // Register the review before publishing the SDK boundary. Consumers
        // must never observe an unclaimed Done followed by a necessary review.
        const livePlan = proposedPlanText?.trim() || null;
        proposedPlanText = null;
        const deferredPlan = existingYieldClaim?.deferredPlanText?.trim() || null;
        const planForReview = livePlan ?? deferredPlan;
        const planReviewTurnId = livePlan ? turn.id : (existingYieldClaim?.deferredPlanTurnId ?? turn.id);
        const planCapabilitySelection = livePlan ? completedCapabilitySelectionText
          : (existingYieldClaim?.deferredPlanCapabilitySelectionText || completedCapabilitySelectionText);
        if (planCycleActive && (completedTurnWasPlanMode || deferredPlan)) {
          if (planForReview) {
            void runPlanReviewFlow(planForReview, planReviewTurnId, planCapabilitySelection);
          } else {
            planCycleActive = false;
          }
        }
      }
      if (suppressSuccessfulYieldBoundary && unsettledBeforeEndTurn.length > 0) {
        emitCodexUsageReceipt(
          unsettledBeforeEndTurn,
          turnOriginByTurnId.get(turn.id)?.model ?? activeTurnModel ?? mutableModel,
          turn.id,
          false,
        );
      }
      if (!suppressSuccessfulYieldBoundary) {
        if (interactionContinuation && interactionCanFinish(interactionContinuation)) {
          retireInteractionClaim(interactionContinuation, false);
        }
        const idleStatusEvent: AgentEvent = {
          type: 'status',
          data: {
            status: 'Done',
            ...liveUsageSnapshot(),
            isRunning: false,
          },
          source: 'codex',
        };
        const doneEvent: AgentEvent = {
          type: 'done',
          data: {
            type: 'codex/event/task_complete',
            result: finalAssistantText,
            usage: codexDoneUsage,
            requestUsage: usageTracker.getRequestMetering(),
            raw: turn,
            plan: latestPlanByTurn.get(turn.id) ?? null,
          },
          source: 'codex',
          agentMeta: nativeForkAnchorAgentMeta(threadId, turn.id),
        };
        if (yieldClaim?.state === 'awaiting') {
          attachYieldContinuationClaim(idleStatusEvent, yieldClaim);
          attachYieldContinuationClaim(doneEvent, yieldClaim);
        } else if (interactionContinuation) {
          idleStatusEvent.turnContinuationId = interactionContinuation.id;
          doneEvent.turnContinuationId = interactionContinuation.id;
          interactionContinuation.pendingBoundaryEvents += 2;
        }
        eventQueue.push(idleStatusEvent);
        // 真实 per-turn 用量 (host 的 today chip / daily_model_usage 记账消费):
        //   promptTokens     = 本 turn 未命中缓存的输入 (不再是 contextTokens 上下文快照)
        //   completionTokens = 本 turn outputTokens（已包含 reasoning 子集，不重复相加）
        //   reasoningTokens  = reasoning 明细子集，仅展示/诊断，不再参与总量求和
        //   cachedTokens     = 本 turn 命中缓存的输入
        //   segments         = 每次 total cursor 前进对应的请求级 usage；定价方必须
        //                      逐段选长上下文档位后再求和，不能拿 turn aggregate 选档
        // 契约: 本 payload **永远是 per-turn 增量语义**, 消费方 (today chip /
        // daily_model_usage 记账) 直接累加, 不做任何 delta 化。整个 turn 没收到
        // tokenUsage/updated 时就是全 0 (该 turn 不记账) — 不退回 contextTokens:
        // 在直接累加的消费方手里, 上下文快照会被当成一笔巨额输入, 高估远糟于漏记。
        eventQueue.push(doneEvent);
      }
      latestPlanByTurn.delete(turn.id);
      if (yieldClaim?.state === 'awaiting') {
        if (completedTurnWasPlanMode && planCycleActive) {
          const livePlan = proposedPlanText?.trim() || null;
          if (livePlan) {
            yieldClaim.deferredPlanText = livePlan;
            yieldClaim.deferredPlanTurnId = turn.id;
            yieldClaim.deferredPlanCapabilitySelectionText = completedCapabilitySelectionText;
          } else if (!yieldClaim.deferredPlanText) {
            yieldClaim.deferredPlanTurnId = turn.id;
            yieldClaim.deferredPlanCapabilitySelectionText = completedCapabilitySelectionText;
          }
        }
        proposedPlanText = null;
        void startYieldContinuation(yieldClaim);
      }
      flushInteractionIdleWaiters();
      flushDeferredTerminalTurnCompletionsIfIdle();
    }

    /**
     * 该 item 是否代表"模型真的干了活"(有输出或有工具副作用)。
     *
     * app-server 会在 turn 开头把用户输入原样 echo 成一个 userMessage item ——
     * translator 明确不消费它(见 translateItemNotification 里"故意不消费"那份清单)。
     * 把这种 echo 算进产出, 过载重投的产出守卫会在**正常事件序**下就立刻生效, 自动
     * 重投等于整体失效(review #844 codex P1)。hookPrompt 与 review 模式开关同理: 既
     * 不是模型输出也没有工具副作用。
     *
     * 未知 / 缺失 type 一律按"有产出"处理: 宁可少重投一次, 不可把可能有副作用的
     * turn 整体重放。
     */
    const ITEM_TYPES_WITHOUT_MODEL_WORK = new Set([
      'userMessage',
      'hookPrompt',
      'enteredReviewMode',
      'exitedReviewMode',
    ]);
    const itemRepresentsModelWork = (item: { type?: unknown } | null | undefined): boolean => {
      const type = typeof item?.type === 'string' ? item.type : null;
      return type === null || !ITEM_TYPES_WITHOUT_MODEL_WORK.has(type);
    };

    const noteAssistantReplyCandidate = (
      turnId: string,
      item: { type?: unknown; text?: unknown; phase?: unknown } | null | undefined,
    ): void => {
      if (item?.type !== 'agentMessage' || typeof item.text !== 'string') return;
      const text = finalizeCodexCitationText(item.text);
      if (text.length === 0) return;
      const current = assistantReplyByTurn.get(turnId) ?? { lastText: '' };
      current.lastText = text;
      if (item.phase === 'final_answer') current.finalText = text;
      assistantReplyByTurn.set(turnId, current);
    };

    /** 取消挂起的过载重投（会话关闭 / 用户打断 / 新 turn 覆盖时调用）。 */
    const cancelOverloadRetry = (reason: string): void => {
      const state = overloadRetry;
      if (!state?.timer) return;
      clearTimeout(state.timer);
      state.timer = null;
      log.info('codex overload retry cancelled', { reason, threadId });
    };

    /**
     * 彻底废弃当前的重投状态：清计时器、摘 signal 监听、置空引用。
     *
     * 与 cancelOverloadRetry 的分工：后者只清计时器（scheduleTurnReplayRetry 排新档
     * 前的 'superseded' 就靠它，那时状态本身还要继续用）。凡是**状态整体作废**的地方
     * 都必须走这个，否则 signal 的 abort 监听会残留在一个已废弃的闭包上。
     */
    const discardOverloadRetry = (reason: string): void => {
      const state = overloadRetry;
      if (!state) return;
      cancelOverloadRetry(reason);
      state.disposeSignalWatch?.();
      state.disposeSignalWatch = null;
      overloadRetry = null;
    };

    /**
     * 空 turnId 的容量拒绝, 要等 turn/start 响应回来才知道说的是哪个 turn。
     *
     * 认领它并落墓碑, 否则 handleTurnStartResp 会把这个**已经报过容量失败**的 turn
     * 正常激活: 一边跑着一个已被拒的 turn, 一边还挂着重投计时器 —— 同一条用户输入
     * 会被执行两遍(review #844 codex P1)。初始 turn/start 与重投 turn/start 两条路
     * 共用本函数。
     */
    const adoptUnidentifiedDeadTurn = (resp: TurnStartResponse, startSeq: number): void => {
      const entry = inFlightStarts.get(startSeq);
      if (!entry?.quarantined) return;
      const turnId = resp.turn?.id;
      if (!turnId) return;
      entry.quarantined = false;
      terminalErroredTurnIds.add(turnId);
      // 这个 turn 的产出可能正躺在缓冲队列里(孤儿守卫武装期间 item / tool 都会被缓冲, 而
      // 缓冲**只**表示我们还没渲染 —— daemon 那边命令早就跑了)。此时它自己的产出记账从未
      // 被置上, 于是补排会照常重放同一条输入, 副作用执行两遍(review #844 codex P1)。
      //
      // 判据是"缓冲里有真的模型 / 工具工作", **不是**"队列非空": 队列里 turn/completed、
      // userMessage echo、tokenUsage 都算一条, 拿长度当证据会把一次零产出的容量拒绝误判成
      // 有产出, 对用户报硬失败 —— 而那一轮其实什么副作用都没发生(review #844 codex P1)。
      if (bufferedModelWorkTurnIds.has(turnId)) {
        producedOutputTurnIds.add(turnId);
        noteRecoveryModelWork(turnId);
        log.info('codex adopted turn had buffered events — treating as produced output', {
          turnId,
          threadId,
        });
      }
      // server 侧这个 turn 可能真的在跑(Stop / 撤单那条来源就是), 落墓碑只挡事件、
      // 不停执行 —— 必须补一次 best-effort interrupt。容量拒绝那条来源里它本就已死,
      // interrupt 是无害的空操作。
      if (threadId) {
        host.request(Method.TurnInterrupt, { threadId, turnId }).catch((e: unknown) => {
          log.warn('quarantined pending start turn interrupt failed (best-effort)', {
            turnId,
            error: e instanceof Error ? e.message : String(e),
          });
        });
      }
      const state = overloadRetry;
      // 被延后的那条失败也要回填 id, 补排时才能清掉它挂起的审批 / 工具上下文。
      if (state?.deferredCapacityFailure?.deadTurnId === null) {
        state.deferredCapacityFailure = { deadTurnId: turnId };
      }
      // turnStarted 可能已经先于响应到达并把这个 id 激活。只落墓碑不清活跃态的话,
      // rescheduleDeferredCapacityFailure 会因为"看起来还有 turn 在跑"而放弃补排(且顺手
      // 清掉延后标记), 而那个 turn 的 turn/completed 又被墓碑压掉 —— 逻辑 send 既没有
      // 下一次重投也没有终态事件, 永久悬空(review #844 codex P1)。与错误自带 id 时的
      // 死 turn 处理保持一致。
      if (currentTurnId === turnId) {
        dismissPendingUserInputForTurn(turnId, 'turn_failed');
        clearActiveToolContextsForTurn(turnId);
        stopActiveRolloutPlanFallback();
        currentTurnId = null;
        isTurnInFlight = false;
      }
      log.info('codex adopted turn/start response id for an id-less capacity failure', {
        turnId,
        threadId,
      });
    };

    /**
     * 挂起的过载重投, 冻结的策略是否比 `mode` 更宽。
     *
     * 重投持的是发射那一刻冻结的 turnParams, 期间任何收紧都不会自动作用到它。判据
     * 必须按严格度直接比"冻结档 vs 目标档", 不能只看"最近一次转换算不算收紧" ——
     * Full access → Ask → Auto 这类中间态下最近一次是放宽, 而冻结的 Full access 仍然
     * 比 Auto 宽(review #844 codex P1)。
     *
     * 公开的 setPermissionMode 会用它覆盖所有仍可能发生的重投窗口。
     */
    /**
     * 本轮 send 的过载重投是否"还会发生"。三种状态都算:
     *   - `timer != null`：退避等待中，计时器持着原消息；
     *   - `inFlight`：计时器已到点、重投 RPC 在途、新 turn 尚未激活；
     *   - `deferredCapacityFailure !== null`：失败已记账、等在途 turn/start settle 后
     *     补排（那一刻既没有计时器也没有 inFlight）。
     *   - `pendingAutomaticRecovery !== null`：WS body 错误已登记、等权威 turn/completed。
     *
     * 抽成单一判据是因为它同时决定三件事: 会话忙不忙(isTurnRunning)、取消要不要收口
     * (signal abort)、权限收紧要不要作用到重投。前几轮每处各写一份, 第三种状态加进来
     * 时漏了两处(review #844 codex/greptile P1)。
     */
    const overloadRetryPending = (
      state: typeof overloadRetry = overloadRetry,
    ): state is NonNullable<typeof overloadRetry> =>
      state != null
      && (
        state.timer != null
        || state.inFlight
        || state.deferredCapacityFailure !== null
        || state.pendingAutomaticRecovery !== null
      );

    /**
     * 逻辑 send 被终态收口(terminal error + Done 都已推出)时, 撤销挂起 / 延后的重投。
     *
     * 不撤销的话重投会在 UI 已经报失败之后照常发生: 最典型的是延后标记 ——
     * `turn/completed(failed)` 抢在我们落墓碑之前到达(空 id 容量拒绝那条路要等
     * turn/start 响应才知道 turn 身份, 这个窗口是真实存在的), 于是 handleTurnCompleted
     * 正常收口成失败; 标记却还挂着, 等在飞的 turn/start settle 时它的 finally 照常补排
     * 一次 —— 用户看到的是失败, 原消息却在他看不到的地方重投, 服务端已发生但未上报的
     * 工具 / 文件操作跟着跑第二遍(review #844 greptile P1)。
     *
     * 语义上这就是"重投资格随收口一起作废": 代价只是这一轮要用户自己再发一次(与本功能
     * 上线前的行为一致), 而另一侧是重复副作用。
     */
    const revokeOverloadRetryOnTerminalSettle = (reason: string): void => {
      if (!overloadRetryPending()) return;
      log.info('codex overload retry revoked — send already settled terminally', { reason, threadId });
      discardOverloadRetry(`terminal-settle:${reason}`);
    };

    const overloadRetryPolicyLooserThan = (mode: PermissionMode): boolean => {
      const state = overloadRetry;
      if (!overloadRetryPending(state)) return false;
      return (
        codexPermissionStrictnessRank(state.launchedPermissionMode)
        < codexPermissionStrictnessRank(mode)
      );
    };

    /**
     * 取消一轮过载重投时, 把它**已经激活**的 turn 一起收掉。
     *
     * 重投的 turnStarted 可能先于它的 turn/start 响应到达(协议允许的乱序), 那时
     * currentTurnId 已经指向这个真实存在的 server turn。只推终态事件、不动它, 那个
     * turn 会在调用方已按"已取消"处理之后继续执行工具(review #844 codex P1)。
     *
     * 自己落墓碑是关键: 之后到达的 turn/completed 会被压掉, 所以收口恰好一次 ——
     * 无论重投响应最终是 resolve(它自己也会落墓碑)还是 reject。
     * handle.abort() 与 sendOpts.signal 两条取消路径共用本函数。
     */
    const teardownActiveTurnForCancellation = (reason: string): void => {
      const turnId = currentTurnId;
      if (!turnId) return;
      terminalErroredTurnIds.add(turnId);
      dismissPendingUserInputForTurn(turnId, 'turn_interrupted');
      clearActiveToolContextsForTurn(turnId);
      if (threadId && !skipIfStaleHost('turn/interrupt')) {
        host.request(Method.TurnInterrupt, { threadId, turnId }).catch((e: unknown) => {
          log.warn('cancelled overload retry turn interrupt failed (best-effort)', {
            reason,
            turnId,
            error: e instanceof Error ? e.message : String(e),
          });
        });
      }
      stopActiveRolloutPlanFallback();
      currentTurnId = null;
      isTurnInFlight = false;
      currentTurnPlanModeActive = false;
    };

    /**
     * 退避等待 / 重投 RPC 在途期间发现本轮 send 已被取消时, 收口逻辑 turn。
     *
     * 只有"coordinator 只 abort 了 sendOpts.signal、没走 handle.abort()"那条路需要
     * 它: abort() 自己已经推过终态并把 overloadRetry 置 null, 所以那条路走到这里时
     * overloadRetry !== state, 不会二次收口。
     *
     * 为什么非推不可: signal 在本文件里原本只是**受理前**的取消边界
     * (rejectIfCancelled 抛 "cancelled before acceptance"), 受理后没人再读它 —— 是
     * 过载重投第一次在受理后去读 signal.aborted。若读到 aborted 就静默 return, 上层
     * 永远等不到终态: desktop 的 SessionTurnActivityTracker 只在终态事件后释放派发
     * 闩, Codex coordinator 刻意等这个事件而不自解锁, hook runner 要等一小时硬超时
     * (review #844 greptile P1)。
     */
    const settleOverloadRetryLogicalTurn = (
      state: NonNullable<typeof overloadRetry>,
      opts: {
        reason: string;
        message: string;
        eventReason: string;
        logMessage: string;
      },
    ): boolean => {
      if (closed || overloadRetry !== state) return false;
      discardOverloadRetry(`settle:${opts.reason}`);
      // 重投的 turnStarted 已先于响应到达时, currentTurnId 指着一个真实在跑的
      // server turn —— 必须一起收掉, 否则它会在调用方按"已取消"处理后继续执行工具。
      teardownActiveTurnForCancellation(opts.reason);
      markInFlightStartsTerminallySettled();
      // 还有 turn/start 在飞时同理: 它的响应晚于本次收口回来, 不隔离就会被正常激活。
      // 全部隔离而不只是最新那个: 取消的语义是"这一轮什么都别再跑"。
      quarantineAllInFlightStarts();
      log.info(opts.logMessage, {
        reason: opts.reason,
        threadId,
      });
      eventQueue.push({
        type: 'error',
        data: {
          message: opts.message,
          isTerminal: true,
          reason: opts.eventReason,
        },
        source: 'codex',
      });
      eventQueue.push({
        type: 'status',
        data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
        source: 'codex',
      });
      return true;
    };

    const settleCancelledOverloadRetry = (
      state: NonNullable<typeof overloadRetry>,
      reason: string,
    ): void => {
      settleOverloadRetryLogicalTurn(state, {
        reason,
        message: 'Codex turn cancelled while waiting for an automatic retry',
        eventReason: 'codex-turn-replay-retry-cancelled',
        logMessage: 'codex overload retry cancelled via send signal — settling logical turn',
      });
    };

    const settleStoppedOverloadRetry = (
      state: NonNullable<typeof overloadRetry>,
      reason: string,
    ): boolean => settleOverloadRetryLogicalTurn(state, {
      reason,
      message: 'Codex turn stopped while waiting for an automatic retry',
      eventReason: 'codex-turn-replay-retry-aborted',
      logMessage: 'codex overload retry stopped — settling logical turn',
    });

    /**
     * 零产出 provider 终态错误的退避重投调度。
     *
     * 返回进度表示已接管本次错误，**调用方必须跳过终态收口**（不推 terminal
     * error、不推 Done status）——否则 UI 会先收口成失败再重投，用户看到一次假
     * 失败闪烁，非交互入口更会直接把这一轮判死。返回 null 表示不接管，按原
     * 终止路径报错。
     *
     * capacity 必须由我们重投：`Selected model is at capacity` 是模型服务槽位不足，
     * OpenAI 侧不做任何重试就把 turn 判死（openai/codex#22390 请求 backoff 重试
     * 至今 open），用户只能手动再发一次。这类抖动通常几秒内自愈，正是客户端该
     * 兜住的部分。
     * terminal-rate-limit 则只接 daemon 已明确耗尽自身 retry budget 的 429，再给
     * 两次较长退避；仍在 willRetry 的 429 与账号额度耗尽都不会进入本函数。
     *
     * 为什么不自动换模型：容量故障往往横扫同一模型的所有 effort 档
     * （2026-06-16 那次 medium/high/xhigh 全线不可用），换档无效；而换模型会
     * 悄悄改变输出的判断风格，属于隐蔽的质量变更。降级留给用户显式选择。
     */
    const scheduleTurnReplayRetry = (
      deadTurnId: string | null,
      policy: TurnReplayRetryPolicy = CAPACITY_RETRY_POLICY,
    ): { attempt: number; maxAttempts: number } | null => {
      const state = overloadRetry;
      if (!state || closed) return null;
      // 本轮已被取消(sendOpts.signal 已 abort)→ 一律不接管, 让这条错误走原终态路径收口。
      // 不判的话: signal 在"初始 turn/start 还在飞、容量通知尚未到达"时 abort, 那个 {once}
      // 监听器因为当时无事可做而被消费掉; 随后到达的空 id 容量拒绝照样建出
      // deferredCapacityFailure, 而补排会在 isCancelled() 上退出 —— 标记留着,
      // overloadRetryPending() 因此恒真, isTurnRunning() 永远为真(review #844 codex P1)。
      if (state.isCancelled()) {
        // 不接管**不等于**什么都不用做: 在飞的 start 必须一起隔离。这条错误随后走终态路径,
        // 而在飞那次 RPC 若 resolve, 取消边界会在 quarantineTurnsAfterStartFailure 之前就把
        // 异常抛出去 —— 于是迟到的 turnStarted 既没有隔离也没有墓碑, 会把这个已被取消的 turn
        // 激活并执行工具(review #844 codex P1)。取消语义是"这一轮什么都别再跑", 所以隔离全部
        // 在飞 start(与 settleCancelledOverloadRetry 一致); 隔离后响应回来时
        // adoptUnidentifiedDeadTurn 会落墓碑 + 补 interrupt。
        // 还要记"已由取消收口过": 这条错误马上就以终态形式发出去了(translator 那边),
        // 而在飞那次 RPC 若最终 **reject**, finalErr 分支看到 initialStartSettledByCancel
        // 为 false 会再推一组 terminal error + Done —— 同一轮收口两次, 而事件不带 send 世代,
        // 期间若已有新一轮 send, 这份过期收口会落到它头上(review #844 codex P1)。
        // 两件事一起做才与 settleCancelledOverloadRetry 同构(它也是 mark + quarantine)。
        markInFlightStartsTerminallySettled();
        quarantineAllInFlightStarts();
        log.info('codex not taking over a replayable failure for an already-cancelled send', {
          kind: policy.kind,
          quarantinedStarts: inFlightStarts.size,
          threadId,
        });
        return null;
      }
      // 空 id 的容量拒绝**无法归属**到具体请求(协议里它既不带 turnId 也不带请求关联)。
      // 只有一个 start 在飞时可以安全地认定就是它; 有两个及以上时(Stop 留下的旧 RPC 仍在飞、
      // 下一轮 send 又已发出)猜错的代价是: 隔离到错的那一个 → 把**已经在 server 上跑过工具**
      // 的新 turn 落墓碑并重放它的输入 → 副作用执行两遍(review #844 codex P1)。
      // 这里选择不接管: 代价只是这一轮要用户自己再发一次, 而错误的一侧是重复副作用。
      if (!deadTurnId && inFlightStarts.size > 1) {
        log.warn('codex id-less replayable failure not attributable — declining takeover', {
          kind: policy.kind,
          inFlightStarts: inFlightStarts.size,
          threadId,
        });
        return null;
      }
      // 本 turn 已产出内容 → 重放会让模型重做已完成的工作（甚至重复副作用），
      // 交回用户决定是否继续，不自动重投。
      //
      // **必须先于下面的 inFlight 延后分支**：重投出来的 turn 完全可能在自己的
      // turn/start 响应 settle 之前就已经发出 item / tool / reasoning，那时
      // state.inFlight 仍为 true，先走延后分支就会把这个已有产出的 turn 落墓碑、
      // 随后重放原消息 —— 已经执行过的命令与文件改动跑第二遍
      // (review #844 codex P1)。这里返回 null 是安全的：有产出意味着该 turn 早已
      // 被 turnStarted 激活，不存在"UI 收口后在途 RPC 又把 turn 激活"的悬空风险。
      // deadTurnId 为空(空 id 容量拒绝)时查不了, 也不必查: 那条路要求 currentTurnId 为
      // null, 即这个 turn 的 turnStarted 还没到, 它的 item / reasoning 不可能被记到自己
      // 名下(全被 stale 闸或缓冲挡住)。缓冲事件那种"看不见的产出"由
      // adoptUnidentifiedDeadTurn 在响应回来、id 已知时补记, 补排再查一次就拦住了。
      // A successful fallback summary is internal progress, not completed user work.
      // If its following generation hits a transient 429 before producing anything,
      // reuse the bounded retry policy and continue the compacted native history.
      const continueSummaryHistory = policy.kind === 'terminal-rate-limit'
        && deadTurnId !== null && completedSummaryRecoveryTurnIds.has(deadTurnId)
        && !normalModelWorkTurnIds.has(deadTurnId);
      if (deadTurnId && producedOutputTurnIds.has(deadTurnId) && !continueSummaryHistory) {
        log.info('codex replayable error after partial output — not auto-retrying', {
          kind: policy.kind,
          threadId,
          deadTurnId,
          inFlight: state.inFlight,
        });
        return null;
      }
      // 上一次重投的 turn/start 还在飞 → 绝不能再排一个。cancelOverloadRetry 只能
      // 清计时器、取消不了在途 RPC，两个请求都可能被 server 接受，同一条用户输入
      // 的工具副作用就会执行两遍（review #844 codex P1）。在途那次自己会走完
      // 成功/失败路径，届时若仍缺容量会重新进入本函数。
      if (inFlightStarts.size > 0) {
        // terminal 429 只在 turn 身份已经明确、没有其它 start 在途时接管。容量拒绝
        // 才有完整的空 id / started-before-response 对账协议；把 429 塞进那套延后
        // 状态会扩大错误归属面，猜错就可能重放已经执行过工具的 turn。
        if (policy.kind !== 'capacity') {
          log.warn('codex terminal rate-limit retry declined while turn/start is pending', {
            inFlightStarts: inFlightStarts.size,
            threadId,
            deadTurnId,
          });
          return null;
        }
        // 关键：**不能返回 null**。null 会让 translator 把这条错误报成终态，把逻辑
        // turn 判死（review #844 codex P1），而在途那次 RPC 随后还可能成功并激活
        // turn —— UI 已收口。这里返回当前进度：错误照样透成非终止状态（UI 继续显示
        // 「正在重试」），但不递增预算、不排新计时器。
        // 同时记账：这条失败只是被**延后**，retry() 的 finally 会在 RPC settle 后
        // 补排一次；不记的话没有任何计时器或终态事件残留，逻辑 send 会永久悬空。
        state.deferredCapacityFailure = { deadTurnId };
        if (!deadTurnId) quarantineLatestInFlightStart();
        // 这个 turn 在 app-server 侧已经死了, 必须**当场**把它从"活跃 turn"上摘掉,
        // 不能等它自己的 turn/completed。事件顺序 turnStarted → 容量错误 →
        // turn/start 响应 下, retry() 的 finally 跑到补排判定时 currentTurnId 还挂着
        // 这具尸体 → 补排条件不成立; 而随后到达的 turn/completed 被墓碑压掉, 只清
        // currentTurnId、不排任何东西 —— 逻辑 send 永久悬空(review #844 codex P1)。
        // 只在确认是同一个 turn 时清: 真有别的 turn 活着说明这条错误不针对当前轮,
        // 那时本就不该补排。
        if (deadTurnId && currentTurnId === deadTurnId) {
          dismissPendingUserInputForTurn(deadTurnId, 'turn_failed');
          clearActiveToolContextsForTurn(deadTurnId);
          stopActiveRolloutPlanFallback();
          isTurnInFlight = false;
          currentTurnId = null;
        }
        log.info('codex turn replay retry already in flight — deferring this failure to it', {
          kind: policy.kind,
          attempt: state.attempt,
          threadId,
          deadTurnId,
        });
        // 初始 RPC 在飞时 attempt 仍是 0（一次重投都还没发生），报 0/4 既难看也不实。
        // 延后的这条失败补排时会消耗第 1 档，所以下限取 1。
        return {
          attempt: Math.max(1, state.attempt),
          maxAttempts: policy.maxAttempts,
        };
      }
      // attempt 是 logical send 级共享预算，不按 failure kind 分桶。混合故障时沿用
      // 已消耗次数，保证策略切换不会续满另一份外层重放额度。
      if (state.attempt >= policy.maxAttempts) {
        log.warn('codex turn replay retry budget exhausted — surfacing terminal error', {
          kind: policy.kind,
          attempts: state.attempt,
          threadId,
        });
        return null;
      }
      // 同一轮 send 只能有一个在飞的重投计时器。
      cancelOverloadRetry('superseded');
      const attempt = state.attempt + 1;
      state.attempt = attempt;
      const delayMs = policy.delayMs(attempt);
      // 该 turn 在 app-server 侧确实已经死了：它挂起的审批 / user-input 必须清掉，
      // 否则重投出来的新 turn 会与旧 turn 的悬空交互混在一起。
      if (deadTurnId) {
        dismissPendingUserInputForTurn(deadTurnId, 'turn_failed');
        clearActiveToolContextsForTurn(deadTurnId);
      } else {
        // 空 id: 那个 turn 的身份要等 turn/start 响应才知道(典型是初始投递的
        // turn/start 还没回包)。不记账的话响应会把这个已被拒的 turn 正常激活,
        // 与刚排上的重投计时器一起把同一条输入跑两遍(review #844 codex P1)。
        quarantineLatestInFlightStart();
      }
      stopActiveRolloutPlanFallback();
      isTurnInFlight = false;
      currentTurnId = null;
      log.info('codex replayable provider failure — scheduling turn/start retry', {
        kind: policy.kind,
        attempt,
        maxAttempts: policy.maxAttempts,
        delayMs,
        threadId,
        deadTurnId,
      });
      // 重投持的是**冻结**策略。排上计时器的这一刻若当前档已经比冻结档更严, 必须
      // (重新)武装延迟中断标记: 收紧若发生在"失败已延后、计时器还没排上"的窗口里,
      // 那个标记会先被原始 turn 的 turn/start 响应消费掉(handleTurnStartResp 无条件
      // 消费它), 等重投真的发出去时已经没有任何东西能拦住它 —— 工具就会在权限已被
      // 撤销后执行(review #844 codex P1)。这里按状态重新推导, 不依赖标记存活。
      if (
        codexPermissionStrictnessRank(state.launchedPermissionMode)
        < codexPermissionStrictnessRank(mutablePermissionMode)
      ) {
        pendingTightenInterrupt = true;
        log.info('codex overload retry armed a tighten interrupt (frozen policy is looser)', {
          frozen: state.launchedPermissionMode,
          current: mutablePermissionMode,
          threadId,
        });
      }
      state.timer = setTimeout(() => {
        state.timer = null;
        if (closed || overloadRetry !== state) return;
        // Codex has already committed this input to the thread. Starting the
        // next turn with the same input would append it to the model history again.
        const continueHistory = continueSummaryHistory
          || (policy.kind === 'terminal-rate-limit' && state.inputAcceptedInNativeHistory);
        void state.retry(continueHistory).catch((error) => {
          // 取消之后 RPC 才 reject：Stop / close / 新 send 都已经各自收口过这一轮
          // （abort 与新 send 会把 overloadRetry 置 null，close 会置 closed）。
          // 此时再报一次 terminal error + Done 会让 UI 二次收口，并把用户主动停止
          // 误报成「重投失败」。只留日志。
          // 成功路径的同款复检在 retry() 内部（cancelledMidFlight）；reject 会绕过
          // 那一段直接落到这里，两条路都要判。
          if (closed || overloadRetry !== state || state.isCancelled()) {
            log.info('codex overload retry rejected after cancellation — not surfacing', {
              attempt,
              error: String(error),
              threadId,
            });
            return;
          }
          // 重投本身失败（含容量再次不足）：转终止错误交回用户，不在这里递归重排——
          // 递归会绕过预算上限，容量故障期把额度烧光。
          log.error('codex overload retry failed', { attempt, error: String(error), threadId });
          // 与原始 turn/start 失败同款隔离：这次 RPC 可能已被 server 接受, 只是响应没
          // 回来。不隔离的话, 先于 reject 到达的 turnStarted 会让 isTurnRunning() 在
          // UI 收口后永真, 晚到的那种则会把一个没人消费的 turn 激活并执行工具
          // (review #844 codex P1)。
          quarantineTurnsAfterStartFailure('overload retry turn/start failed', {
            ownsSession: sendGeneration === state.sendGen,
          });
          eventQueue.push({
            type: 'error',
            data: { message: `turn/start retry failed: ${String(error)}`, isTerminal: true },
            source: 'codex',
          });
          eventQueue.push({
            type: 'status',
            data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
            source: 'codex',
          });
        });
      }, delayMs);
      return { attempt, maxAttempts: policy.maxAttempts };
    };

    /**
     * turn/start RPC 级失败(超时 / 拒绝)后的孤儿隔离。
     *
     * RPC 失败**不代表** server 没建 turn —— daemon 可能已经接受了 turn/start, 只是
     * 响应没回来。所以必须三件事一起做: 立孤儿守卫(之后迟到的 turnStarted 不得重新
     * 激活会话)、把可能已被 started-before-resp 激活的活跃 turn 收掉(墓碑 + 清状态 +
     * best-effort interrupt)、把缓冲的歧义 started 坐实成孤儿。
     *
     * 过载重投的 RPC 失败走同一套: 只推 terminal error + Done 的话, 迟到的
     * turnStarted 会在 UI 已收口之后把一个没人消费的 turn 激活并执行工具; 而先于
     * reject 到达的那种则会让 isTurnRunning() 永真, 下一条 send 被并发守卫挡死
     * (review #844 codex P1)。
     */
    const quarantineTurnsAfterStartFailure = (
      reason: string,
      opts?: { ownsSession?: boolean },
    ): void => {
      turnStartFailedWithoutTurnId = true;
      // currentTurnId 未必属于**这一次**失败的请求: Stop 之后下一轮 send 可能已经激活了它
      // 自己的 turn, 这时把它当孤儿收掉 = 误杀一个合法在跑的 turn(review #844 codex P1)。
      // 只有"我这一轮还拥有会话"时才动它; 否则只留孤儿守卫与缓冲清理。
      const mayClaimActiveTurn = opts?.ownsSession !== false;
      if (currentTurnId && mayClaimActiveTurn) {
        const orphanTurnId = currentTurnId;
        terminalErroredTurnIds.add(orphanTurnId);
        if (threadId) {
          host.request(Method.TurnInterrupt, { threadId, turnId: orphanTurnId }).catch((e2: unknown) => {
            log.warn('turn/start-failure orphan interrupt failed (best-effort)', {
              reason,
              turnId: orphanTurnId,
              error: e2 instanceof Error ? e2.message : String(e2),
            });
          });
        }
        currentTurnId = null;
        isTurnInFlight = false;
        currentTurnPlanModeActive = false;
      }
      // 缓冲集是**会话级共享**的, 只有"没有别的 start 在飞"时才能把里面的 id 整体坐实成
      // 孤儿。还有 start 在飞时集子里可能躺着**它**的合法 started: Stop 会武装孤儿守卫,
      // 于是下一轮 send 的 turnStarted 同样先进缓冲等对账。无条件清理会给它落墓碑 +
      // interrupt, 它的 turn/start 响应随后拒绝激活 —— 那一轮既没有活跃 turn 也没有终态
      // 事件, 永久卡 generating。ownsSession 挡不住这条: 那个守卫只护 currentTurnId
      // (review #844 codex P1)。
      //
      // 留着不动是正确的收口: 在飞那次的响应本身就是权威对账者(id 不一致的坐实成孤儿并
      // interrupt, 自己的正常激活); 它若也失败, 轮到它调用本函数时 inFlightStarts 已空,
      // 集子在那时才被清。本函数的两个调用点都在各自请求 endTurnStart 之后, 所以这里的
      // size>0 只可能是**别的**请求。
      if (inFlightStarts.size === 0) {
        for (const bufferedId of bufferedOrphanTurnIds) {
          terminalErroredTurnIds.add(bufferedId);
          settleBufferedTurnReconcile(bufferedId, false);
          if (threadId) {
            host.request(Method.TurnInterrupt, { threadId, turnId: bufferedId }).catch((e2: unknown) => {
              log.warn('buffered orphan turn interrupt failed (best-effort)', {
                reason,
                turnId: bufferedId,
                error: e2 instanceof Error ? e2.message : String(e2),
              });
            });
          }
        }
        bufferedOrphanTurnIds.clear();
        bufferedTurnEventQueues.clear();
      } else {
        log.debug('leaving buffered turns to the surviving turn/start response', {
          reason,
          bufferedTurnIds: [...bufferedOrphanTurnIds],
          inFlightStarts: inFlightStarts.size,
        });
      }
    };

    /**
     * 在途的 turn/start settle 后, 补排那条被延后的容量失败。
     *
     * 两条 start 路径共用: 重投自己的 RPC, 以及初始投递的 RPC(空 id 容量拒绝会落在它
     * 还在飞的窗口里)。只有新 turn 确实没能激活时才补排（它被落了墓碑、响应因此拒绝
     * 激活）; turn 活了就说明那条错误针对的是别的 turn, 不该重排。预算耗尽时必须自己
     * 推终态, 否则逻辑 send 永久悬空。
     *
     * rpcSettledOk=false（RPC reject / 本地取消边界）时不补排: 那条路各自有终态收口,
     * 在这里再排一个计时器会与它并存 —— UI 已收口, 原消息却仍被静默重投。
     */
    const rescheduleDeferredCapacityFailure = (
      state: NonNullable<typeof overloadRetry>,
      rpcSettledOk: boolean,
    ): void => {
      const deferred = state.deferredCapacityFailure;
      if (!deferred) return;
      // **只有真正接手时才清掉标记**。此前是一进函数就清: 被取消的旧 send 的 finally 把
      // 当前(属于新 send 的)状态传进来, 随后任一 early return 都会把新 send 的延后失败
      // 丢掉 —— 那一轮既不重投也不收口, 逻辑 turn 永久悬空(review #844 greptile P1)。
      if (!rpcSettledOk) {
        // 只有"标记归属本轮、而本轮 RPC 失败"时才会到这里(见调用点), 那条失败已由终态收口。
        state.deferredCapacityFailure = null;
        return;
      }
      if (closed || overloadRetry !== state) return;
      // 已取消却还挂着延后标记 → **必须收口**, 不能静默返回: 标记留着会让
      // overloadRetryPending() 恒真, isTurnRunning() 永远为真, 上层派发闩不释放
      // (review #844 codex P1)。settleCancelledOverloadRetry 会 discard 状态(标记随之清掉)
      // 并推终态; 重复调用是无害的 no-op(它自查 overloadRetry !== state)。
      if (state.isCancelled()) {
        settleCancelledOverloadRetry(state, 'deferred capacity failure on a cancelled send');
        return;
      }
      if (currentTurnId !== null || isTurnInFlight) return;
      // 还有别的 start 在飞 → 这条失败交给那一次的 settle 去补排, 本次不排:
      // 否则又回到"两个 start 并存"的形状(review #844 codex P1)。
      if (inFlightStarts.size > 0) return;
      state.deferredCapacityFailure = null;
      if (scheduleTurnReplayRetry(deferred.deadTurnId)) return;
      log.warn('codex deferred capacity failure exhausted the retry budget', {
        attempt: state.attempt,
        threadId,
      });
      eventQueue.push({
        type: 'error',
        data: {
          message: 'Selected model is at capacity. Please try a different model.',
          isTerminal: true,
        },
        source: 'codex',
      });
      eventQueue.push({
        type: 'status',
        data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
        source: 'codex',
      });
    };

    const GUARDIAN_REVIEW_FAILURE_PREFIX = 'Automatic approval review failed:';

    const handleGuardianReviewCompleted = (params: ItemGuardianApprovalReviewCompletedNotification): void => {
      if (seenGuardianReviewIds.has(params.reviewId)) return;
      seenGuardianReviewIds.add(params.reviewId);
      const rationale = params.review.rationale?.trim();
      const failedClosedBecauseReviewerUnavailable =
        params.review.status === 'denied' &&
        rationale?.startsWith(GUARDIAN_REVIEW_FAILURE_PREFIX) === true;
      if (params.review.status === 'timedOut' || failedClosedBecauseReviewerUnavailable) {
        nativeAutoReviewUnavailable = true;
        nativeApprovalsReviewerRouteSupported = false;
        approvalsReviewerRouteSupported = false;
        // approvalsReviewer 是 thread sticky setting:只改本地布尔值只会影响下一次 turn/start,
        // 当前 turn 后续审批仍会继续撞已经失效的 Guardian。立即把当前 thread 的后续审批切到
        // user protocol,使同一 turn 从下一次审批起进入 Cindy 当前模型 fallback;RPC 失败仍由
        // 下一 turn 的显式字段兜底(codex 报)。
        void pushThreadSettings({ approvalsReviewer: 'user' });
        log.warn('Codex native Auto reviewer unavailable; keeping Auto with Cindy fallback', {
          reviewId: params.reviewId,
          turnId: params.turnId,
          providerId: mutableProviderId ?? null,
          model: mutableModel,
          status: params.review.status,
        });
        return;
      }
      if (params.review.status === 'denied') {
        // Match Claude Auto: a real classifier verdict is authoritative. Codex has
        // already blocked the action and returned the denial to the model; do not
        // weaken Auto by offering a user override prompt.
        log.info('Codex automatic approval review denied action', {
          reviewId: params.reviewId,
          turnId: params.turnId,
          targetItemId: params.targetItemId,
          actionType: params.action.type,
          riskLevel: params.review.riskLevel,
          rationale: params.review.rationale,
        });
      }
    };

    // ── subscribeThread: notification 路由 + approval handlers ─────────────
    const handlers: ThreadEventHandlers = {
      // 强制退役(账号切换/auth 失效)时由 host 发结构化信号，按本会话自身真实状态收口。
      // 空闲/已完成 → 静默失效；真实在飞(turn in-flight / turn/start pending /
      // overload retry) → 清理在途状态并推终态 error + Done。
      // 不能在 host 层用空 turnId 的 transport error 广播：error handler 的
      // targetsPendingTurn 要求非空 turnId、wasTurnRunning 不含 overload retry，
      // pending/retry 会话会收不了口（busy 永久卡死）。所以由这里统一收口。
      hostForcedRetire: ({ reason }) => {
        sessionHostForceRetired = true;
        subscriptionInvalidatedByTransport = false;
        resetCodexGenerationTiming(translatorRt);
        // Either branch below ends the stream. Session then auto-closes without
        // calling handle.close(), so retire the local bridge instance here.
        if (!opts.remoteHostId && !hosted && !opts[LOCAL_AGENT_CLIENT]) closeCodexMcpInstance();

        const hadPendingWork =
          isTurnInFlight
          || isTurnStartPending
          || overloadRetryPending()
          || yieldContinuationInFlight
          || activeYieldContinuationClaim() != null;
        log.info('Codex session forced retirement received', {
          threadId,
          turnId: currentTurnId,
          reason,
          hadPendingWork,
          pendingToolCount: pendingToolItemIds.size,
        });
        if (!hadPendingWork) {
          log.info('idle Codex session invalidated by forced host retirement', { threadId });
          eventQueue.end();
          return;
        }
        discardYieldContinuationClaims('app-server force-retired');

        // turn/start 可能尚未返回 id。先把所有在途请求标为已收口并隔离，随后 RPC
        // reject/迟到 resolve 时复用既有 finally/墓碑路径，不再发第二组终态。
        markInFlightStartsTerminallySettled();
        quarantineAllInFlightStarts();
        discardOverloadRetry('app-server force-retired');
        // 强制退役后 host 不再投递后代 turn/completed 通知, 与 close /
        // transport-error 同款: 先把仍在跑的子代理卡收成终态, 否则渲染端在
        // parent 已推 Done 之后仍会看到子代理卡永久转圈。
        for (const update of subagentLiveCards.drainRunningForShutdown()) emitSubagentCardUpdate(update);
        subagentLiveCards.clear();
        dismissAllPending('app_server_force_retired', 'deny');
        dismissAllPendingUserInput('transport_error');
        activeToolContexts.clear();
        approvalDenials.clear();
        completedActiveToolTurns.clear();
        capabilitySelectionTextByTurnId.clear();
        capabilitySelectionTextByThreadId.clear();
        descendantParentThreadByThreadId.clear();
        rootTurnIdByDescendantThreadId.clear();
        terminalDescendantTurnIds.clear();
        descendantUsageStateByThread.clear();
        stopActiveRolloutPlanFallback();
        resetUpstreamIdleForTurnEnd();
        const retiredTurnId = currentTurnId ?? undefined;
        if (currentTurnId) terminalErroredTurnIds.add(currentTurnId);
        currentTurnId = null;
        isTurnInFlight = false;
        isTurnStartPending = false;
        currentTurnPlanModeActive = false;
        pendingTurnStartPlanMode = null;
        const retiredUnsettledUsage = takeUnsettledTurnUsage(retiredTurnId);

        eventQueue.push({
          type: 'error',
          data: {
            message: `app-server force-retired: ${reason}`,
            isTerminal: true,
            willRetry: false,
            reason: 'app-server-force-retired',
            ...(retiredUnsettledUsage ? { usage: retiredUnsettledUsage } : {}),
          },
          source: 'codex',
        });
        eventQueue.push({
          type: 'status',
          data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
          source: 'codex',
        });
        // 该 host 已被永久替换，handle 不可能原地恢复。结束内部事件流，让已启动的
        // Session 走既有 auto-close → Maker lazy create；尚未启动 event loop 的
        // Session 会在下一次 send 明确失败后 drain 到这里并重建。
        eventQueue.end();
      },
      threadStarted: (params) => {
        const sid = params.thread?.id;
        if (sid && sid !== sdkSessionId) sdkSessionId = sid;
        if (sdkSessionId) {
          eventQueue.push({ type: 'session_id', data: sdkSessionId, source: 'codex' });
        }
      },
      descendantThreadStarted: (params) => {
        // 0.145 不会为 spawn 出的子线程发 thread/started(血缘主路径已改走 spawn item,
        // 见 registerDescendantThreadRouting);保留本 handler 兼容会发的新版 codex,
        // 它还带 thread.model —— 实际模型观测值优先于 spawn 参数与配置兜底。
        const childThreadId = params.thread.id;
        const parentThreadId = params.thread.parentThreadId;
        if (!parentThreadId || childThreadId === parentThreadId) return;
        const observedIdentity = host.getObservedSubagentIdentity?.(childThreadId);
        const childModel = observedIdentity?.model ?? (
          typeof params.thread.model === 'string' && params.thread.model.length > 0
            ? params.thread.model
            : undefined
        );
        registerDescendantThreadRouting(childThreadId, parentThreadId);
        const replayed = subagentLiveCards.noteDescendantThread(childThreadId, parentThreadId, childModel);
        if (replayed) {
          emitSubagentCardUpdate(replayed, descendantUpdateLifecycle(childThreadId));
        }
      },
      descendantNotification: handleDescendantNotification,
      turnStarted: (params) => {
        if (ownsManualCompact(params.turn.id)) {
          currentTurnId = params.turn.id;
          isTurnInFlight = true;
          threadMayHaveRollout = true;
          beginCodexGenerationTurn(translatorRt, params.turn.id);
          if (manualCompact?.cancelled) {
            void host.request(Method.TurnInterrupt, { threadId, turnId: params.turn.id })
              .catch((error: unknown) => retireManualCompact(error instanceof Error ? error : new Error(String(error))));
          }
          return;
        }
        // turn/start RPC 已失败(超时/拒绝)但 daemon 实际已建 turn — 迟到的孤儿
        // turnStarted 不得重新激活已报终态错误的会话 (greptile P1): 立墓碑 +
        // 补 interrupt 让 daemon 停掉这个没人消费的 turn。分支先于 stale 闸
        // (codex R15 P1): 闸对 idle 孤儿只立墓碑, turnStarted 必须走这里补
        // interrupt; 被闸先拦就发不出了。已墓碑/已完成的 id 不重复进分支
        // (interrupt 不重复发), 交给下面的闸拦。
        if (
          turnStartFailedWithoutTurnId
          && currentTurnId === null
          && !terminalErroredTurnIds.has(params.turn.id)
          && !completedTurnIds.has(params.turn.id)
        ) {
          if (isTurnStartPending) {
            // 新 turn/start 在飞 → 归属不明 (失败 RPC 的孤儿 vs 在飞 RPC 合法的
            // started-before-resp, 协议层无法区分): 缓冲隔离, 等响应按 turnId
            // 对账 (codex R9 P2)。直接接受会让孤儿 turn 的 item 事件渲染到
            // 本次 send 下。
            bufferedOrphanTurnIds.add(params.turn.id);
            log.debug('buffering ambiguous turnStarted until turn/start response arrives', {
              turnId: params.turn.id,
              threadId,
            });
            return;
          }
          terminalErroredTurnIds.add(params.turn.id);
          log.warn('ignoring orphan turnStarted from a failed turn/start — interrupting server-side turn', {
            turnId: params.turn.id,
            threadId,
          });
          if (threadId) {
            host.request(Method.TurnInterrupt, { threadId, turnId: params.turn.id })
              .catch((e: unknown) => {
                log.warn('orphan turn interrupt failed (best-effort)', {
                  turnId: params.turn.id,
                  error: e instanceof Error ? e.message : String(e),
                });
              });
          }
          return;
        }
        // terminal error 已经为该 turn 收口时，晚到的 start 只能忽略，等待 completed 做清理。
        if (shouldIgnoreStaleTurnEvent(params.turn.id)) return;
        // 终态已先到的 turn (墓碑) 不得被乱序晚到的 started 重新置活。
        if (turnsCompletedBeforeStartResp.has(params.turn.id)) return;
        threadMayHaveRollout = true;
        const wasSameTurn = currentTurnId === params.turn.id;
        // started 先于响应到达时归属方只能推断: 只有一个 start 在飞 → 就是它; 多个 → 认不出,
        // 不登记(读取方按"归属不明"从严处理)。
        const startedOwnerEntries = [...inFlightStarts.entries()];
        const startedOwner = startedOwnerEntries.length === 1
          ? startedOwnerEntries[0]
          : undefined;
        const existingTurnOrigin = turnOriginByTurnId.get(params.turn.id);
        const turnModel = startedOwner?.[1].model ?? existingTurnOrigin?.model ?? activeTurnModel;
        const startedServiceTier = startedOwner?.[1].serviceTier;
        const turnServiceTier = startedServiceTier !== undefined
          ? startedServiceTier
          : existingTurnOrigin?.serviceTier;
        turnOriginByTurnId.set(params.turn.id, {
          usageRoute: startedOwner?.[1].usageRoute ?? existingTurnOrigin?.usageRoute ?? activeUsageRoute(),
          startSeq: startedOwner?.[0] ?? null,
          sendGen: startedOwner?.[1].sendGen ?? sendGeneration,
          startedAtMs:
            startedOwner?.[1].startedAtMs
            ?? (existingTurnOrigin
              ? existingTurnOrigin.startedAtMs
              : (startedOwnerEntries.length === 0 ? Date.now() : 0)),
          ...(turnModel ? { model: turnModel } : {}),
          ...(turnServiceTier !== undefined ? { serviceTier: turnServiceTier } : {}),
        });
        // Notifications may arrive before the turn/start RPC response. Bind the
        // selector at the same unique-owner boundary as turnOrigin so an early
        // MCP elicitation sees the accepted send's capability choice. Multiple
        // starts, quarantined starts, and already-settled cancellations remain
        // unbound and therefore fail closed.
        if (
          !wasSameTurn &&
          startedOwner &&
          !startedOwner[1].quarantined &&
          !startedOwner[1].terminalSettled
        ) {
          bindRootCapabilitySelection(
            params.turn.id,
            startedOwner[1].capabilitySelectionText,
          );
        }
        activateRootTurn(params.turn.id);
        // turn 开始 → 球在上游,起 idle 表。后续产品进展会重置;status / account_usage 心跳不算。
        armUpstreamIdle();
        // turn/start 在飞期间权限档或可写根被收紧 (turnStarted 通知可能先于 turn/start resp
        // 到达) → 拿到 id 立即补中断, 与 handleTurnStartResp 互斥消费同一标记。
        if (pendingTightenInterrupt || pendingWritableRootRevocationInterrupt) {
          pendingTightenInterrupt = false;
          pendingWritableRootRevocationInterrupt = false;
          void interruptTurnForPermissionTighten(params.turn.id);
        }
        if (!wasSameTurn) currentTurnPlanModeActive = pendingTurnStartPlanMode ?? planCycleActive;
        terminalErroredTurnIds.delete(params.turn.id);
        // Generation starts at the local receipt of turn/started, never at the
        // earlier RPC response. The helper is idempotent for duplicate started
        // notifications, including when the response already adopted this id.
        beginCodexGenerationTurn(translatorRt, params.turn.id);
        // 产出记账**不在这里清**: 它按 turn id 存(producedOutputTurnIds), 新 turn 天然
        // 从"零产出"起算, 同一 turn 的重复 / 迟到 started 也不会抹掉已记的账 —— 这两条
        // 以前靠 `if (!wasSameTurn)` 的时序守卫维持(review #844 codex P1), 现在是结构性的。
        // **不在这里重置 overloadRetry.attempt**:过载重投本身会开出新 turn,
        // 在这里清预算等于每次重投都续满次数 → 容量故障期无限重试烧额度。
        // 预算只在 send() 收到用户新消息时重置。
        log.debug('SDK ▶ turn start', {
          turnId: params.turn.id,
          model: mutableModel,
          effort: mutableEffort,
          permissionMode: mutablePermissionMode,
          serviceTier: serviceTierState.value ?? null,
          fastMode: fastModeFromServiceTier(serviceTierState.value),
        });
      },
      tokenUsageUpdated: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.tokenUsageUpdated?.(params))) return;
        const isSettledTurnLateUsage = Boolean(
          params.turnId &&
          !isTurnInFlight &&
          !isTurnStartPending &&
          !bufferedOrphanTurnIds.has(params.turnId) &&
          !terminalErroredTurnIds.has(params.turnId) &&
          completedTurnIds.has(params.turnId),
        );
        if (isSettledTurnLateUsage) {
          const cumulativeTotal = params.tokenUsage?.total;
          const last = params.tokenUsage?.last;
          if (!cumulativeTotal) return;
          const previousCursor = acceptedUsageTotalByThread.get(params.threadId);
          const previousTotal =
            previousCursor?.generation === usageExecutionGeneration ? previousCursor.total : undefined;
          const reconciled = reconcileCodexUsageBreakdown(previousTotal, cumulativeTotal, last);
          if (reconciled.nextCursor) {
            acceptedUsageTotalByThread.set(params.threadId, {
              generation: usageExecutionGeneration,
              total: reconciled.nextCursor,
            });
          }
          if (reconciled.segments.length > 0) {
            const turnOrigin = turnOriginByTurnId.get(params.turnId);
            const turnServiceTier = turnOrigin?.serviceTier;
            const observed = opts.resolveUsagePriceVariant?.({
              threadId: params.threadId,
              inputTokens: last?.inputTokens ?? 0,
              outputTokens: last?.outputTokens ?? 0,
              cacheReadTokens: last?.cachedInputTokens ?? 0,
            });
            const resolvedModel =
              (typeof observed === 'object' ? observed.model : undefined)
              ?? turnOrigin?.model ?? activeTurnModel ?? mutableModel;
            const modelConfirmed = typeof observed === 'object' && Boolean(observed.model?.trim());
            const priceVariant =
              (typeof observed === 'object' ? observed.priceVariant : observed) ??
              ((turnServiceTier !== undefined ? turnServiceTier : serviceTierState.value) === 'ultrafast'
                ? 'ultrafast'
                : fastModeFromServiceTier(turnServiceTier !== undefined ? turnServiceTier : serviceTierState.value)
                  ? 'priority'
                  : 'standard');
            const lateSegments: UsageSegment[] = reconciled.segments.map((seg) => ({
              id: nextCodexUsageReceiptId('codex'),
              ...seg,
              ...(resolvedModel ? { model: resolvedModel } : {}),
              modelConfirmed,
              priceVariant,
            }));
            for (const seg of lateSegments) {
              usageTracker.ingestRequestMeteringOnly(seg);
            }
            emitCodexUsageReceipt(lateSegments, turnOrigin?.model ?? activeTurnModel ?? resolvedModel, params.turnId, false);
          }
          return;
        }
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        const reportedWindow = params.tokenUsage?.modelContextWindow;
        if (typeof reportedWindow === 'number' && Number.isFinite(reportedWindow) && reportedWindow > 0) {
          lastNativeContextWindowTurnId = params.turnId || null;
        }
        lastModelContextWindow = resolveUsageContextWindow(reportedWindow ?? null);
        usageTracker.setContextWindow(lastModelContextWindow ?? 0);
        const last = params.tokenUsage?.last;
        if (!last) return;
        lastTurnTokenUsage = last;
        const cached = last.cachedInputTokens ?? 0;
        const cacheWrite = last.cacheWriteInputTokens ?? 0;
        const totalInput = last.inputTokens ?? 0;
        const cumulativeTotal = params.tokenUsage?.total;
        if (!cumulativeTotal) return;
        const previousCursor = acceptedUsageTotalByThread.get(params.threadId);
        const previousTotal =
          previousCursor?.generation === usageExecutionGeneration ? previousCursor.total : undefined;
        const hasBillableLast =
          last.inputTokens > 0 ||
          last.cachedInputTokens > 0 ||
          cacheWrite > 0 ||
          last.outputTokens > 0 ||
          last.reasoningOutputTokens > 0;
        // Native compact emits a context-only frame: cumulative billing is
        // unchanged, all breakdown fields are zero, and last.totalTokens is
        // the new context estimate. Refresh the gauge without charging it again.
        if (!hasBillableLast && ownsManualCompact(params.turnId)
          && Number.isFinite(last.totalTokens) && last.totalTokens > 0) {
          manualCompact!.estimatedTokensAfter = last.totalTokens;
          usageTracker.setContextTokensAfterCompact(last.totalTokens);
        }
        // Reconcile against the monotonic cumulative total cursor so dropped or
        // out-of-order notifications never permanently lose tokens, while normal
        // single-step frames preserve exact per-request boundaries for pricing.
        const reconciled = reconcileCodexUsageBreakdown(previousTotal, cumulativeTotal, last);
        if (reconciled.segments.length > 0 && reconciled.nextCursor) {
          const turnOrigin = turnOriginByTurnId.get(params.turnId);
          const turnServiceTier = turnOrigin?.serviceTier;
          acceptedUsageTotalByThread.set(params.threadId, {
            generation: usageExecutionGeneration,
            total: reconciled.nextCursor,
          });
          const observed = opts.resolveUsagePriceVariant?.({
            threadId: params.threadId,
            inputTokens: totalInput,
            outputTokens: last.outputTokens ?? 0,
            cacheReadTokens: cached,
          });
          const resolvedModel =
            (typeof observed === 'object' ? observed.model : undefined)
            ?? turnOrigin?.model ?? activeTurnModel ?? mutableModel;
          const modelConfirmed = typeof observed === 'object' && Boolean(observed.model?.trim());
          const priceVariant =
            (typeof observed === 'object' ? observed.priceVariant : observed) ??
            ((turnServiceTier !== undefined ? turnServiceTier : serviceTierState.value) === 'ultrafast'
              ? 'ultrafast'
              : fastModeFromServiceTier(turnServiceTier !== undefined ? turnServiceTier : serviceTierState.value)
                ? 'priority'
                : 'standard');
          const acceptedSegments: UsageSegment[] = reconciled.segments.map((seg) => ({
            id: nextCodexUsageReceiptId('codex'),
            ...seg,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            modelConfirmed,
            priceVariant,
          }));
          // Gap segment (if any) precedes `last` so `usageTracker.lastApi` reflects
          // the true latest request context size while turn totals match `delta`.
          // Root foreground segments settle at turn boundary (`done`, terminal `error`,
          // or non-done flush) rather than emitting an extra event per intermediate frame.
          const hadRequestThisTurn = usageTracker.getCacheStats().turn.apiCalls > 0;
          const previousContextTokens = usageTracker.snapshot().contextTokens;
          for (const seg of acceptedSegments) {
            usageTracker.ingestApiCallUsage(seg);
          }
          // Input/cache-only segments still belong in the ledger, but cannot
          // pair already reported output with a later generation denominator.
          let settledReading = false;
          if (last.outputTokens > 0) {
            const calibration = settleCodexSpeedUsage(translatorRt, last);
            if (calibration) log.debug('SDK ▷ token speed calibration', { turnId: params.turnId, ...calibration });
            settledReading = calibration?.requestTps !== undefined;
          }
          // The tool can run for minutes with no further delta to flush this settlement, and a
          // request's own reading must not wait for the next request's events (at most one a request).
          // A new request can consume a large tool result without producing a speed sample.
          // Publish its context once while this turn is active, even if no text delta follows.
          const contextChanged = isTurnInFlight && currentTurnId === params.turnId
            && hadRequestThisTurn && totalInput > 0 && totalInput !== previousContextTokens;
          if (contextChanged || (last.outputTokens > 0 && (translatorRt.generationPendingToolIds.size > 0 || settledReading))) pushStatus(lastStatusText);
          else maybePushUsageRefresh();
          // Maker Memory flush 观察 (A 轻版: 只打日志). makerMemoryEnabled 关时 controller 为 null。
          if (memoryFlushController) {
            const snap = usageTracker.snapshot();
            memoryFlushController.onUsageUpdate(snap.contextTokens, snap.contextWindow);
          }
        } else {
          log.debug('ignoring duplicate or out-of-order Codex usage snapshot', {
            threadId: params.threadId,
            turnId: params.turnId,
            previousTotal: previousTotal?.totalTokens ?? null,
            cumulativeTotal: cumulativeTotal.totalTokens,
          });
        }
        // 压缩风暴熔断 (见 compaction-storm.ts)。喂**上报的 input 总量**而不是
        // usageTracker 快照: 判据比的是「压缩前后同一口径的水位」, 而 tracker 的
        // contextTokens 掺了本地口径的换算与跨 turn 累计, 拿它比会把口径差当成压缩效果。
        const stormDecision = compactionStormTracker.noteUsage(totalInput, Date.now());
        if (stormDecision?.escalate) {
          // reason 与 message 一起取: renderer 会用 reason 的本地化文案盖掉 message,
          // 两者必须同源, 否则用户看到的那半可能与证据不符 (见该函数注释)。
          const { reason, message } = buildCompactionStormTerminalError({
            ineffectiveCount: stormDecision.ineffectiveCount,
            contextTokens: stormDecision.contextTokens,
            elapsedMs: stormDecision.elapsedMs,
            switchedModel: modelSwitchRecord,
          });
          log.error('codex compaction storm escalated to terminal error (compaction not converging)', {
            threadId,
            turnId: params.turnId,
            ineffectiveCount: stormDecision.ineffectiveCount,
            // pre / post 一起记: 排查时最有说服力的一行就是"把 pre 那么大的历史压完,
            // 总量还是 post" —— 风暴时典型是 30k 的历史压出 326k 的总量。
            preCompactionTokens: stormDecision.preCompactionTokens,
            contextTokens: stormDecision.contextTokens,
            elapsedMs: stormDecision.elapsedMs,
            reportedContextWindow: params.tokenUsage?.modelContextWindow ?? null,
            effectiveContextWindow: lastModelContextWindow,
            reason,
            ...(modelSwitchRecord ? { modelSwitch: modelSwitchRecord } : {}),
          });
          // 熔断后重新计数: 用户若选择继续 (发新消息前上游又压了几轮), 不会因为
          // 残留计数在下一条 usage 上立刻二次熔断。
          compactionStormTracker.reset();
          // 复用 idle watchdog 的收口路径 (终态墓碑 + error + turn 收口 + interrupt)。
          // ignorePendingTools: idle watchdog 停表是因为"球在 daemon 手里, 不该算它
          // 超时"; 而这里的判据是"压缩本身失效了", 与球在谁手里无关。留着那道闸只会
          // 让残留的未收口工具条目把熔断挡在门外, 用户继续看着它循环。
          interruptTurnForProviderFailure({
            reason,
            message,
            logLabel: 'compaction storm — interrupting current turn',
            ignorePendingTools: true,
          });
        }
      },
      turnDiffUpdated: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.turnDiffUpdated?.(params))) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        publishTurnDiff(threadId, params.turnId, params.cindyOmitted === 'oversized' ? null : params.diff);
      },
      turnCompleted: (params) => {
        if (ownsManualCompact(params.turn.id)) {
          const error = params.turn.status === 'completed'
            ? undefined
            : new Error(params.turn.error?.message ?? manualCompact?.error?.message ?? `Codex compact ${params.turn.status}`);
          finishManualCompact(error);
          return;
        }
        // buffered turn 的终态同样进队列等对账 (greptile R11 P1 + codex R12 P1):
        // 合法 → 激活后按序重放, handleTurnCompleted 自然收口 send; 孤儿 →
        // 整队丢弃。直接处理会让孤儿 completed 提前收口在飞 send
        // (handleTurnCompleted 在 currentTurnId===null 下也收口 emit done);
        // 直接丢弃会把尸体 turn 激活成 in-flight, send 永久卡 generating。
        if (enqueueIfBufferedTurn(params.turn.id, () => handlers.turnCompleted?.(params))) return;
        // 只拦 idle 孤儿 (codex R15 P1): 无 pending 时它的 completed 会走
        // currentTurnId===null 的收口分支 emit 假 done。这里**只**落墓碑, 不补 interrupt ——
        // 这个 turn 已经结束了, interrupt 是纯浪费的 RPC(与 tombstoneIdleOrphanTurn 的分工)。
        // terminal/completed
        // 墓碑 turn 的迟到 completed 仍走 handleTurnCompleted 的正常
        // bookkeeping (suppressTerminalUi 分支, 不重复出 UI 事件) — 不能上
        // 整个 stale 闸。
        if (isIdleOrphanTurnId(params.turn.id)) {
          terminalErroredTurnIds.add(params.turn.id);
          return;
        }
        if (nativeRecovery && params.turn.id === currentTurnId && !terminalErroredTurnIds.has(params.turn.id)) {
          nativeRecovery.publish('codex', 'turn/completed', { status: params.turn.status });
        }
        handleTurnCompleted(params);
      },
      itemStarted: (params) => {
        // 血缘不能跟着 turn 对账队列一起迟到:AppServerHost 只为未知 child 缓冲 5s。
        // 卡片/翻译仍在队列内,这里只保留 provisional claim；父 turn 被接受后
        // 重放 item 才 commit root route，孤儿则 discard。
        const reservedChildThreadIds = reserveSubagentSpawnLineage(params.item);
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.itemStarted?.(params), {
          modelWork: itemRepresentsModelWork(params.item),
        })) {
          rememberPendingSpawnLineage(params.turnId, reservedChildThreadIds);
          return;
        }
        if (shouldIgnoreStaleTurnEvent(params.turnId)) {
          discardPendingSpawnLineageIds(reservedChildThreadIds);
          return;
        }
        if (params.item.type === 'contextCompaction' && !compactingTurnIds.has(params.turnId)) {
          compactingTurnIds.add(params.turnId);
          // Native compaction owns this wait; retain the bounded upstream-idle
          // watchdog instead of interrupting it on an earlier reconnect deadline.
          if (params.turnId === currentTurnId) {
            clearReconnectStall();
            turnRetryTracker.reset();
          }
        }
        if (interceptProposedPlanItem(params.turnId, params.item)) {
          discardPendingSpawnLineageIds(reservedChildThreadIds);
          return;
        }
        // 模型已开始产出 → 本 turn 不再适合被过载重投整体重放。SDK echo 类 item
        // (userMessage 等)不算产出, 见 itemRepresentsModelWork。
        if (itemRepresentsModelWork(params.item)) {
          producedOutputTurnIds.add(params.turnId);
          noteRecoveryModelWork(params.turnId, params.item);
        }
        noteActiveToolContext(params.item, params.turnId);
        noteToolItemLifecycle(params.item, 'started');
        if (interceptAsyncUserInput(params, 'started')) return;
        // 先登记再翻译:子线程通知可能紧随 spawn item 到达,映射就位才不丢首帧。
        const translatedItem = withFrozenSubagentSpawnIdentity(params.item, params.turnId);
        const translatedParams = translatedItem === params.item
          ? params
          : { ...params, item: translatedItem };
        const replayedSubagentUpdate = noteSubagentSpawnItem(
          translatedItem,
          params.turnId,
          'started',
        );
        translateItemNotification('started', translatedParams, eventQueue, {
          rt: translatorRt,
          log,
          onCompactBoundary: handleCompactBoundary,
          onItemBoundary: () => pushItemStatus(translatedItem),
          resolveCollabTargets: (_tool, receiverThreadIds) =>
            subagentLiveCards.resolveCollabTargets(receiverThreadIds),
        });
        // 重放帧后发:translator 刚推的 running 帧不得把已重放出的终态盖回去。
        if (replayedSubagentUpdate) emitSubagentCardUpdate(replayedSubagentUpdate);
      },
      itemUpdated: (params) => {
        const reservedChildThreadIds = reserveSubagentSpawnLineage(params.item);
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.itemUpdated?.(params), {
          modelWork: itemRepresentsModelWork(params.item),
        })) {
          rememberPendingSpawnLineage(params.turnId, reservedChildThreadIds);
          return;
        }
        if (shouldIgnoreStaleTurnEvent(params.turnId)) {
          discardPendingSpawnLineageIds(reservedChildThreadIds);
          return;
        }
        if (interceptProposedPlanItem(params.turnId, params.item)) {
          discardPendingSpawnLineageIds(reservedChildThreadIds);
          return;
        }
        if (itemRepresentsModelWork(params.item)) {
          producedOutputTurnIds.add(params.turnId);
          noteRecoveryModelWork(params.turnId, params.item);
        }
        noteActiveToolContext(params.item, params.turnId);
        rememberYieldedExecCells(params.turnId, params.item, 'updated');
        if (interceptAsyncUserInput(params, 'updated')) return;
        // updated 也要登记映射,顺序与 started / completed 一致(先登记 → 翻译 → 后发重放帧)。
        // V1 的 spawn 是长跑 item(started → updated* → completed):started 那帧若没到我们手里
        // (turn 缓冲、stale turn 丢弃、上游省略),映射就要一直等到 completed 才建立 —— 期间
        // 子线程的 item / token / turn 终态全被缓冲,卡片在整个运行期(可能好几分钟)没有实时
        // 数据,最后才一次性补上。那恰好是本 PR 要解决的问题本身(review)。
        const translatedItem = withFrozenSubagentSpawnIdentity(params.item, params.turnId);
        const translatedParams = translatedItem === params.item
          ? params
          : { ...params, item: translatedItem };
        const replayedSubagentUpdateOnUpdated = noteSubagentSpawnItem(
          translatedItem,
          params.turnId,
          'updated',
        );
        translateItemNotification('updated', translatedParams, eventQueue, {
          rt: translatorRt,
          log,
          onCompactBoundary: handleCompactBoundary,
          resolveCollabTargets: (_tool, receiverThreadIds) =>
            subagentLiveCards.resolveCollabTargets(receiverThreadIds),
        });
        if (translatedItem.type === 'agentMessage' || translatedItem.type === 'reasoning') maybePushUsageRefresh();
        if (replayedSubagentUpdateOnUpdated) {
          emitSubagentCardUpdate(replayedSubagentUpdateOnUpdated);
        }
      },
      itemCompleted: (params) => {
        const reservedChildThreadIds = reserveSubagentSpawnLineage(params.item);
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.itemCompleted?.(params), {
          modelWork: itemRepresentsModelWork(params.item),
        })) {
          rememberPendingSpawnLineage(params.turnId, reservedChildThreadIds);
          return;
        }
        const collabTerminalKey = collabTerminalItemKey(params.turnId, params.item);
        if (collabTerminalKey && handledCollabTerminalItemIds.has(collabTerminalKey)) {
          discardPendingSpawnLineageIds(reservedChildThreadIds);
          return;
        }
        let isLateCollabTerminal = false;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) {
          // A non-transport terminal error can close the logical turn before the
          // authoritative turn/completed arrives. Keep the same one-shot late
          // collab carve-out open for that error tombstone, otherwise the stale
          // guard would swallow the child's terminal item and leave its task card
          // running forever.
          if (
            !collabTerminalKey
            || (!completedTurnIds.has(params.turnId) && !terminalErroredTurnIds.has(params.turnId))
          ) {
            discardPendingSpawnLineageIds(reservedChildThreadIds);
            return;
          }
          isLateCollabTerminal = true;
        }
        if (interceptProposedPlanItem(params.turnId, params.item)) {
          discardPendingSpawnLineageIds(reservedChildThreadIds);
          return;
        }
        if (collabTerminalKey) handledCollabTerminalItemIds.add(collabTerminalKey);
        if (params.item.type === 'userMessage' && params.turnId === currentTurnId && overloadRetry
          && turnOriginByTurnId.get(params.turnId)?.sendGen === overloadRetry.sendGen) {
          overloadRetry.inputAcceptedInNativeHistory = true;
        }
        if (params.item.type === 'contextCompaction') {
          compactingTurnIds.delete(params.turnId);
          if (ownsManualCompact(params.turnId)) manualCompact!.boundarySeen = true;
          if (threadModelProvider === localSummaryProvider && overloadRetry?.automaticRecoveryAttempted) {
            completedSummaryRecoveryTurnIds.add(params.turnId);
          }
        }
        if (itemRepresentsModelWork(params.item)) {
          producedOutputTurnIds.add(params.turnId);
          noteRecoveryModelWork(params.turnId, params.item);
        }
        if (interceptAsyncUserInput(params, 'completed')) return;
        noteAssistantReplyCandidate(params.turnId, params.item);
        completeActiveToolContext(params.item, params.turnId);
        rememberYieldedExecCells(params.turnId, params.item, 'completed');
        // This late item belongs to an already-terminal parent. The parent
        // cleanup already cleared its pending tools; touching the shared
        // lifecycle set here would re-arm the currently active turn's idle
        // watchdog with a fresh budget.
        if (!isLateCollabTerminal) noteToolItemLifecycle(params.item, 'completed');
        // 防御:spawn item 的 started phase 若被上游省略,completed 仍能补上映射。
        const translatedItem = withFrozenSubagentSpawnIdentity(params.item, params.turnId);
        const translatedParams = translatedItem === params.item
          ? params
          : { ...params, item: translatedItem };
        const replayedSubagentUpdateOnCompleted = noteSubagentSpawnItem(
          translatedItem,
          params.turnId,
          'completed',
        );
        const itemEventQueue = collabTerminalEventQueue(params.turnId, isLateCollabTerminal);
        const denialKey = approvalDenialKey(params.threadId, params.turnId, params.item.id);
        const approvalDenialReason = approvalDenials.get(denialKey)?.reason;
        approvalDenials.delete(denialKey);
        translateItemNotification('completed', translatedParams, itemEventQueue, {
          rt: translatorRt,
          log,
          background: isLateCollabTerminal,
          approvalDenialReason,
          compactTrigger: manualCompact?.turnId === params.turnId ? 'manual' : 'auto',
          onCompactBoundary: handleCompactBoundary,
          resolveCollabTargets: (_tool, receiverThreadIds) =>
            subagentLiveCards.resolveCollabTargets(receiverThreadIds),
        });
        // A late V1 spawn completion is the spawn tool closing, not necessarily
        // the child closing. Reassert a running compact state, or an explicit
        // failed/stopped tracker state; a completed replay would only duplicate
        // the translator's own frame.
        const shouldReplayLateSubagentState =
          collabItemHasRunningAgentState(params.item)
          || replayedSubagentUpdateOnCompleted?.status === 'failed'
          || replayedSubagentUpdateOnCompleted?.status === 'stopped';
        if (!isLateCollabTerminal || shouldReplayLateSubagentState) {
          if (replayedSubagentUpdateOnCompleted) {
            emitSubagentCardUpdate(
              replayedSubagentUpdateOnCompleted,
              isLateCollabTerminal
                ? {
                  turnScope: 'background',
                  backgroundTurnStartedAt:
                    turnOriginByTurnId.get(params.turnId)?.startedAtMs ?? 0,
                }
                : {},
            );
          }
        }
        // item 完成后, 若 turn 仍在跑, 先回到 'Generating...' 兜底 — 下一条 item 起来会再覆盖。
        // turn/completed 在 turn 结束时会 push 'Done' 终态, 不需要在这里特判。
        // 迟到的旧 turn 收口只允许发 background 结果,不能给当前 turn 注入前台状态。
        if (isTurnInFlight && !isLateCollabTerminal) pushStatus('Generating...');
      },
      responseCompleted: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.responseCompleted?.(params))) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        noteCodexResponseEnded(translatorRt, params.turnId);
      },
      responseTiming: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.responseTiming?.(params))) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        // A generation time that arrived after its usage replaces the reading just shown.
        if (noteCodexResponseTiming(translatorRt, params) && lastUsageRefreshAt !== 0) pushStatus(lastStatusText);
      },
      itemOmitted: (params) => {
        // 正文超限被宿主丢弃的条目不再展示, 但它仍是这一轮真实发生过的工作 (常见是写过大文件):
        // 与 itemStarted / itemCompleted 一样记产出, 否则容量 / 429 后会整轮重放、重复副作用。
        // 读不到 type 时 itemRepresentsModelWork 按有产出处理。
        const modelWork = itemRepresentsModelWork(params.item);
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.itemOmitted?.(params), { modelWork })) return;
        const collabTerminalKey = params.phase === 'completed'
          ? collabTerminalItemKey(params.turnId, params.item) : undefined;
        if (collabTerminalKey && handledCollabTerminalItemIds.has(collabTerminalKey)) return;
        let isLateCollabTerminal = false;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) {
          if (!collabTerminalKey || !params.item.id
            || !translatorRt.collabToolItems.has(params.item.id)
            || (!completedTurnIds.has(params.turnId) && !terminalErroredTurnIds.has(params.turnId))) return;
          isLateCollabTerminal = true;
        }
        if (collabTerminalKey) handledCollabTerminalItemIds.add(collabTerminalKey);
        if (modelWork) {
          producedOutputTurnIds.add(params.turnId);
          noteRecoveryModelWork(params.turnId, params.item);
        }
        if (params.phase === 'completed') completeActiveToolContext(params.item, params.turnId);
        if (params.phase !== 'updated' && !isLateCollabTerminal) noteToolItemLifecycle(params.item, params.phase);
        // started 已经出过 tool_use 的工具要补一个不含正文的收尾, 否则会话一直认为它在跑。
        const terminalCollab = translateOmittedItem(params.phase, params,
          collabTerminalEventQueue(params.turnId, isLateCollabTerminal), {
            rt: translatorRt, log, background: isLateCollabTerminal,
          });
        if (terminalCollab) {
          // Closing a spawn tool does not prove its child completed. Reassert
          // the existing tracker state without inventing omitted agent states.
          const update = noteSubagentSpawnItem(terminalCollab, params.turnId, 'completed');
          if (update) emitSubagentCardUpdate(update, isLateCollabTerminal ? {
            turnScope: 'background',
            backgroundTurnStartedAt: turnOriginByTurnId.get(params.turnId)?.startedAtMs ?? 0,
          } : {});
        }
      },
      agentMessageDelta: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.agentMessageDelta?.(params), {
          modelWork: true,
        })) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        producedOutputTurnIds.add(params.turnId);
        noteRecoveryModelWork(params.turnId);
        translateAgentMessageDelta(params, eventQueue, { rt: translatorRt, log });
        maybePushUsageRefresh();
      },
      turnPlanUpdated: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.turnPlanUpdated?.(params))) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        latestPlanByTurn.set(params.turnId, params.plan);
        translatePlanUpdatedNotification(params, eventQueue);
      },
      reasoningSummaryTextDelta: (params) => {
        // thinking 流同样算产出(与非缓冲路径一致)。
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.reasoningSummaryTextDelta?.(params), { modelWork: true })) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        // thinking 流也算产出：模型已经在这一轮里工作了，整体重放不再等价。
        producedOutputTurnIds.add(params.turnId);
        noteRecoveryModelWork(params.turnId);
        translateReasoningSummaryTextDelta(params, eventQueue, { rt: translatorRt, log });
        maybePushUsageRefresh();
      },
      reasoningSummaryPartAdded: (params) => {
        // thinking 流同样算产出(与非缓冲路径一致)。
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.reasoningSummaryPartAdded?.(params), { modelWork: true })) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        producedOutputTurnIds.add(params.turnId);
        noteRecoveryModelWork(params.turnId);
        translateReasoningSummaryPartAdded(params, eventQueue, { rt: translatorRt, log });
      },
      reasoningTextDelta: (params) => {
        // thinking 流同样算产出(与非缓冲路径一致)。
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.reasoningTextDelta?.(params), { modelWork: true })) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        producedOutputTurnIds.add(params.turnId);
        noteRecoveryModelWork(params.turnId);
        translateReasoningTextDelta(params, eventQueue, { rt: translatorRt, log });
        maybePushUsageRefresh();
      },
      accountRateLimitsUpdated: (params) =>
        translateAccountRateLimitsUpdated(params, eventQueue, { rt: translatorRt, log }),
      threadStatusChanged: (params) => {
        // Idle / NotLoaded / SystemError 由 turn/completed + error 主导, 这里不重复 emit。
        // 只把 Active.activeFlags 翻成 "Waiting on approval/input..." status 文案。
        if (!isTurnInFlight) return;
        if (params.status.type !== 'active') return;
        const flags = params.status.activeFlags;
        if (flags.includes('waitingOnApproval')) pushStatus('Waiting on approval...');
        else if (flags.includes('waitingOnUserInput')) pushStatus('Waiting on input...');
      },
      threadSettingsUpdated: (params) => {
        // server 端权威设置快照 (响应我们的 thread/settings/update, 或 server 自身降级)。
        // 把本地 mutable 三态对齐 server 真相 —— 最关键是 serviceTier: 模型不支持 fast
        // 时 server 会把它降级, 这里第一时间感知, getFastMode() 立刻反映正确值, 不必等
        // 某个 turn 的响应推断。通知恒带完整 ThreadSettings, 故 serviceTier 总是 present。
        const s = params.threadSettings;
        hostedSettingsConfirmation?.(params.threadId, s);
        const before = serviceTierState.value ?? null;
        const beforeModel = mutableModel;
        serviceTierState.value = normalizeServiceTier(s.serviceTier) ?? null;
        // 只对齐 wire 值: server 会把请求 id 规范化(`gpt-5.4` → `gpt-5.4-codex`),那个变体
        // 目录里没有。**刻意不动 mutableCatalogModel** —— 否则窗口上限会因为查不到目录条目
        // 而停止收敛(见该变量注释)。
        if (typeof s.model === 'string' && s.model) mutableModel = s.model;
        if (mutableModel !== beforeModel) {
          refreshCodexAutoReviewerRoute(params.threadId);
        }
        // ReasoningEffort 的 'none' 不属于 Effort。恢复后的快照经常把 effort 留空
        // (null / '' / 'none')——那只表示这条通知没带档位，不能把任务已存的档位
        // 清掉，否则下一轮子代理会掉回目录默认 low。显式档位(含本轮 setEffort)
        // 仍然覆盖；空字符串是「这个模型不用推理」的持久哨兵，server 默认值不得填上。
        const nextEffort = reconcileMutableEffortFromThreadSettings(mutableEffort, s.effort);
        const effortChanged = nextEffort !== mutableEffort;
        mutableEffort = nextEffort;
        // 快照里的真实档位是这条线程实际在用的档，算已选。空快照
        // （null / '' / 'none'）不会改 mutableEffort，也不能把「从未存过」
        // 提升成已选，否则目录默认 high 又会被登记给宿主。
        if (effortChanged && isStoredCodexEffort(s.effort)) hasSelectedEffort = true;
        // 快照真的改了档位时，已经登记过的智能路由要跟上。还没登记过就别写：
        // 空的 prompt 会先占位，随后的 thread/start 会用对齐后的档位正式登记。
        if (effortChanged && codexProxyPromptRegistered) {
          registerCodexDeveloperInstructions(params.threadId, registeredDeveloperInstructions);
        }
        if (before !== (serviceTierState.value ?? null)) {
          log.debug('thread/settings/updated reconciled serviceTier', {
            threadId: params.threadId,
            from: before,
            to: serviceTierState.value ?? null,
            fastMode: fastModeFromServiceTier(serviceTierState.value),
          });
        }
      },
      autoApprovalReviewStarted: (params: ItemGuardianApprovalReviewStartedNotification) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.autoApprovalReviewStarted?.(params))) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        log.debug('Codex automatic approval review started', {
          reviewId: params.reviewId,
          turnId: params.turnId,
          targetItemId: params.targetItemId,
          actionType: params.action.type,
        });
      },
      autoApprovalReviewCompleted: (params) => {
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.autoApprovalReviewCompleted?.(params))) return;
        if (shouldIgnoreStaleTurnEvent(params.turnId)) return;
        handleGuardianReviewCompleted(params);
      },
      guardianWarning: (params: GuardianWarningNotification) => {
        // The completed review carries the actionable denial/timeout details. Keep the
        // warning for diagnostics to avoid rendering a duplicate error card.
        log.warn('Codex Guardian warning', { threadId: params.threadId, message: params.message });
      },
      warning: (params) => {
        // App-server can keep the configured tier in its snapshot while
        // explicitly dropping it from requests for an unsupported model.
        if (params.threadId && /^Configured service tier .+ will be omitted from requests\.$/.test(params.message)) {
          hostedSettingsConfirmation?.(params.threadId, undefined);
        }
        if (params.message.startsWith(CODEX_HTTPS_FALLBACK_WARNING_PREFIX)) {
          log.info('codex fell back to HTTPS transport; reconnect deadline cleared', { threadId });
          clearReconnectStall();
        }
      },
      error: (params) => {
        if (manualCompact && (params.scope === 'transport' || !params.turnId || ownsManualCompact(params.turnId))) {
          manualCompact.error = new Error(params.error?.message ?? 'Codex compact failed');
          if (params.scope === 'transport') {
            subscriptionInvalidatedByTransport = true;
            retireManualCompact(manualCompact.error);
          }
          // A retryable error isn't a terminal; wait for the native turn result.
          return;
        }
        // buffered turn 的 error (含终态) 同样进队列等对账 (greptile R11 P1 +
        // codex R12 P1): 合法 → 激活后重放走正常终端路径收口 send; 孤儿 →
        // 丢弃, 不得让孤儿 error 终结合法 send。
        if (enqueueIfBufferedTurn(params.turnId, () => handlers.error?.(params))) return;
        let effectiveParams = params;
        let isTerminalError = params.willRetry !== true;
        const isTransportError = params.scope === 'transport';
        if (isTransportError) {
          subscriptionInvalidatedByTransport = true;
          // 订阅已作废(app-server 崩了 / IO 断开)→ 后代通知**永远不会再到**,而 tracker 只靠
          // 后代 turn/completed 写终态。不在这里收口,渲染端会一直留着最后一帧 running:进程
          // 早就死了,子代理卡还在原地转圈(review)。这条路径与 close() / cleanup-failure 是
          // 同一类,只是入口不同 —— 复用同一套终态快照 + 清 tracker。
          for (const update of subagentLiveCards.drainRunningForShutdown()) emitSubagentCardUpdate(update);
          subagentLiveCards.clear();
          dismissAllPendingUserInput('transport_error');
          activeToolContexts.clear();
          approvalDenials.clear();
          completedActiveToolTurns.clear();
          capabilitySelectionTextByTurnId.clear();
          capabilitySelectionTextByThreadId.clear();
          descendantParentThreadByThreadId.clear();
          rootTurnIdByDescendantThreadId.clear();
          terminalDescendantTurnIds.clear();
          submittedUserInputByTurn.clear();
          clearAllPendingUserInputInteractions();
          cancelActiveYieldContinuation('transport error');
        }
        if (!isTransportError && shouldIgnoreStaleTurnEvent(params.turnId)) return;
        if (nativeRecovery && !isTransportError) {
          nativeRecovery.publish('codex', 'error', { willRetry: params.willRetry === true });
        }
        const targetsPendingTurn = isTurnStartPending && currentTurnId === null && Boolean(params.turnId);
        // 空 turnId 的容量拒绝: 过载重投的 RPC 还在飞、而它的 turnStarted 尚未到达时,
        // currentTurnId 是 null 且 isTurnInFlight 是 false —— 上面两条既有判据都不成立,
        // 这条错误会被当 stale 整条丢掉。后果是既不落墓碑也不记账, 随后到达的
        // turn/start 响应把这个已经报过容量失败的 turn 激活成活跃 turn, 剩余重投预算
        // 被绕过, 只能等它自己的 turn/completed 收口成硬失败(review #844 codex P1)。
        // 只对**过载类**放行: 其它空 id 终态错误(含 transport)保持既有行为, 免得把
        // 与本轮无关的错误误认成"针对当前 turn"。
        // 判据用 isTurnStartPending 而**不是** overloadRetry.inFlight: 后者只由重投路径
        // 设置, 初始投递的 turn/start 在飞时永远为 false —— 那个窗口里的空 id 容量拒绝
        // 一样会被丢掉, 响应随后激活一个已被拒的 turn, 自动重投预算整轮白给
        // (review #844 codex P1)。
        // 归属唯一时(只有一个 start 在飞)才认它。两个及以上在飞时这条通知无法归属:
        // 既不能接管重投(猜错就重放已跑过工具的 turn), 也**不能**让它走终态 —— 后者会
        // 拿别人的错误把当前这一轮判死, 而那一轮的响应随后照样会被激活, 于是"UI 已收口、
        // 工具还在跑"(review #844 codex P1)。
        // 不认 → 落到既有的 `stale codex terminal error ignored` 分支被丢掉, 这是安全的:
        // 真属于某个 turn 的话, server 随后会为那个 turn 发权威的 turn/completed(failed),
        // 收口由它完成。
        // 判定同样优先吃结构化 codexErrorInfo, 文案只作老 daemon 兜底: 这条判据决定
        // 空 id 的容量拒绝能不能被归属到在飞的 turn/start, 漏判 = 整轮重投预算白给。
        const idLessCapacityError =
          params.turnId === ''
          && isTerminalError
          && parseOverloadError(
            params.error?.message ?? '',
            extractNonSecretErrorSignals(params.error?.message ?? '').errorStatus,
            codexErrorInfoTag(params.error?.codexErrorInfo),
          ) !== null;
        const idLessAttributable = inFlightStarts.size === 1;
        const targetsIdLessPendingStart =
          idLessCapacityError
          && isTurnStartPending
          && currentTurnId === null
          && idLessAttributable;
        // 空 id 的容量拒绝什么时候才算"活跃 turn 的"。
        //
        // 判据是**它自己的 admission 还没回包**: 空 turnId 这个形状的含义就是"server 还没能
        // 告诉你是哪个 turn", 也就是容量在 admission 阶段被拒。活跃 turn 的 turn/start 若已
        // 经回包, 它早就过了 admission —— 之后真为它发的容量错误一定带得上 turnId。所以此时
        // 的空 id 通知只可能来自别处(最典型: 被 Stop 的旧 send, 它的 turn id 我们从没学到),
        // 认在活跃 turn 头上的后果是: scheduleTurnReplayRetry 拿 currentTurnId 当死 turn, 把一
        // 个正常在跑的 turn 落墓碑、撤销重投、推 Done, 而 server 侧那个 turn 还在执行工具
        // (review #844 codex/greptile P1)。
        //
        // 覆盖三种此前漏掉或猜错的形状, 收敛成一条:
        //  - 活跃 turn 的 start 已 settle、登记表里躺着**别人**的 start(Stop 留下的旧 RPC);
        //  - 活跃 turn 的 start 已 settle、且**没有任何** start 在飞(上一条的对称情形);
        //  - 归属未知(拿不到 origin.startSeq)。
        // 保留的是唯一合法形状: started-before-resp —— 活跃 turn 是它自己那次仍在飞的 start
        // 生出来的, 那条空 id 拒绝确实可能是它的 admission。
        // 只收紧**容量**这一类: 其它空 id 终态错误保持既有行为, 免得顺手改了无关语义。
        const activeTurnStartSeq =
          currentTurnId !== null ? turnOriginByTurnId.get(currentTurnId)?.startSeq ?? null : null;
        const idLessCapacityTargetsActiveTurn =
          isTurnInFlight
          && currentTurnId !== null
          && activeTurnStartSeq !== null
          && inFlightStarts.has(activeTurnStartSeq)
          && !hasOtherInFlightStart(activeTurnStartSeq);
        const targetsCurrentTurn =
          params.turnId === currentTurnId
          || (params.turnId === ''
            && isTurnInFlight
            && (!idLessCapacityError || idLessCapacityTargetsActiveTurn))
          || targetsPendingTurn
          || targetsIdLessPendingStart;
        // Interrupt only an identified active turn. Generic reconnect notices
        // and errors without a turn ID do not prove this turn's model was rejected.
        const downshiftRejection = isTransportError ? undefined
          : previousCompactionModelRejection(params.threadId, params.turnId);
        if (
          !isTerminalError && !isTransportError && isTurnInFlight &&
          params.threadId === threadId && params.turnId && params.turnId === currentTurnId &&
          isCodexAccessRejectedError(params.error, downshiftRejection)
        ) {
          if (reconnectStallCleanupTurnId === params.turnId || skipIfStaleHost('turn/interrupt')) return;
          if (overloadRetry?.pendingAutomaticRecovery?.deadTurnId === params.turnId) {
            overloadRetry.pendingAutomaticRecovery = null;
          }
          const rejection = classifyCodexError(params.error, downshiftRejection);
          interruptTurnForProviderFailure({
            reason: rejection.reason,
            message: rejection.message,
            logLabel: 'Codex provider rejected model access — interrupting current turn',
            ignorePendingTools: true,
            modelRejectionError: params.error,
          });
          return;
        }
        if (
          !isTerminalError &&
          targetsCurrentTurn &&
          parseReconnectAttemptMessage(params.error?.message ?? '') !== null
        ) {
          const reconnectTurnId = params.turnId || currentTurnId;
          const turnStartedAt = reconnectTurnId ? turnOriginByTurnId.get(reconnectTurnId)?.startedAtMs ?? 0 : 0;
          const observedCapacity =
            reconnectStallCapacitySignal
            ?? (!opts.remoteHostId && sid
              ? (() => {
                const latest = this.deps.getObservedCodexUpstreamCapacity?.(sid, threadId);
                return latest && latest.observedAt >= turnStartedAt - 5_000
                  && latest.observedAt > upstreamCapacityIgnoredThrough ? latest : null;
              })()
              : null)
            ?? (parseOverloadError(
              params.error?.message ?? '',
              undefined,
              codexErrorInfoTag(params.error?.codexErrorInfo),
            )?.kind === 'capacity'
              ? { code: 'server_is_overloaded' as const, observedAt: Date.now() }
              : null);
          if (observedCapacity) {
            reconnectStallCapacityNoticeEmitted = true;
            handleObservedUpstreamCapacity(observedCapacity, {
              turnId: reconnectTurnId,
              emitNotice: false,
            });
            effectiveParams = {
              ...effectiveParams,
              error: {
                ...effectiveParams.error,
                codexErrorInfo: 'serverOverloaded',
              },
            };
          } else {
            // error notification 可能抢在 turnStarted / turn/start response 前到达；这里
            // 先按 params.turnId 绑定 deadline，turnStarted 随后会把 generation 重新绑定
            // 到已接受的 turn，不让这类乱序事件漏掉静默重连卡死。
            armReconnectStall(reconnectTurnId);
          }
        }
        if (isTerminalError && isTransportError && !targetsCurrentTurn) {
          translateErrorNotification(effectiveParams, eventQueue, { rt: translatorRt, log });
          return;
        }
        if (isTerminalError && !targetsCurrentTurn) {
          log.warn('stale codex terminal error ignored', {
            errorTurnId: params.turnId,
            currentTurnId,
            isTurnInFlight,
          });
          return;
        }
        // ── retry-loop 终局升级 (issue #677) ──
        // 远端摸不到 Codex 后端时 daemon 无限发 willRetry=true — 协议层设计上
        // willRetry 不收口, 但持续性不可达 (403 / Network unreachable / timeout)
        // 意味着 retry 永远不会成功。同 turn 计数/时长超阈值后合成终态错误,
        // 落入下面与原生终态 error 完全相同的收口路径。
        // auth 相关错误 (缺失 401 / 无效凭证 marker) 排除: 它们走 auth 修复 UX
        // (「同步登录态」/ 重新登录), 升级成「后端不可达」会抢路径并误导排查
        // (review: PR #715 五轮审核 P1 — 判定与 translator 共用 isAuthRelated*)。
        // rate-limit / usage-limit (429 / quota) 同样排除 (codex R12 P2):
        // 那是 provider 让等的正常退避窗口, daemon 的 willRetry 会在窗口后
        // 成功; 升级成「后端不可达」+ proxy/VPN 引导既误杀可恢复重试又误导
        // 排查方向。willRetry 透出 (networkRetryNotice) 不受影响, 用户仍能
        // 看到「在限流退避」。
        if (!isTerminalError && targetsCurrentTurn) {
          const rawMessage = params.error?.message ?? '';
          const retrySignals = extractNonSecretErrorSignals(rawMessage);
          const isRateLimitBackoff = retrySignals.errorStatus === 429 || retrySignals.usageLimit;
          const isCompactionReconnect =
            compactingTurnIds.has(params.turnId || currentTurnId || '') &&
            parseReconnectAttemptMessage(rawMessage) !== null;
          // The upstream-idle watchdog bounds native compaction, and the capacity
          // watchdog bounds proxy/server-confirmed model-at-capacity retries.
          if (
            !isAuthRelatedErrorMessage(rawMessage)
            && !isRateLimitBackoff
            && !isCompactionReconnect
            && !reconnectStallCapacitySignal
          ) {
            const decision = turnRetryTracker.track(
              params.turnId || currentTurnId || '(pending)',
              Date.now(),
            );
            if (decision.escalate) {
              // 本地收口后 daemon 侧原 turn 还在无限 retry — fire-and-forget 补
              // interrupt, 否则它继续烧远端资源, 还可能与下一轮 send 的新 turn
              // 撞车 (review: PR #715 五轮审核 P1)。失败仅 warn: 本地已按终态
              // 处理, daemon 死亡/重启时该 turn 自然消失。
              if (params.threadId && params.turnId) {
                host.request(Method.TurnInterrupt, {
                  threadId: params.threadId,
                  turnId: params.turnId,
                }).catch((e: unknown) => {
                  log.warn('escalated turn interrupt failed (best-effort)', {
                    turnId: params.turnId,
                    error: e instanceof Error ? e.message : String(e),
                  });
                });
              }
              // 出站路径快照只对本地有意义 (远端 daemon 自己出网, 见
              // buildBackendUnreachableMessage 注释)。必须带 threadId: host 侧靠它
              // 定位本次请求实际打的上游 (codex 的出口随会话 provider 变), 查不到就
              // 返回 null 而不是拿「最近一条」凑。读取按 best-effort: 诊断绝不能反过来
              // 把已经在收口的错误路径搞崩。
              let outboundPath = null as OutboundPathFact | null;
              if (!opts.remoteHostId && this.deps.getOutboundPathFact) {
                try {
                  outboundPath = this.deps.getOutboundPathFact({
                    threadId: params.threadId,
                  }) ?? null;
                } catch (e) {
                  log.warn('outbound path fact lookup failed (best-effort)', {
                    error: e instanceof Error ? e.message : String(e),
                  });
                }
              }
              const message = buildBackendUnreachableMessage({
                isRemote: Boolean(opts.remoteHostId),
                remoteHostId: opts.remoteHostId,
                retryCount: decision.retryCount,
                elapsedMs: decision.elapsedMs,
                lastError: rawMessage,
                outboundPath,
              });
              log.error('codex retry-loop escalated to terminal error (backend unreachable)', {
                threadId: params.threadId,
                turnId: params.turnId,
                retryCount: decision.retryCount,
                elapsedMs: decision.elapsedMs,
                // 与用户看到的消息同源;`at` 让排查者判断这条判定有多新
                // (系统代理判定有 TTL 缓存, 陈旧快照要按陈旧解读)。
                ...(outboundPath ? { outboundPath } : {}),
              });
              effectiveParams = { ...params, willRetry: false, error: { message } };
              isTerminalError = true;
            }
          }
        }
        const wasTurnRunning =
          isTurnInFlight
          || targetsPendingTurn
          || yieldContinuationInFlight
          || activeYieldContinuationClaim() != null
          || interactionContinuation != null;
        if (isTerminalError && targetsCurrentTurn && !isTransportError) {
          const recoveryTurnId = effectiveParams.turnId || currentTurnId || '';
          // error notification 只登记恢复意图并保持 logical turn 运行；
          // 权威 turn/completed 才负责收口旧 turn 与发起一次 HTTP 重投。
          if (recordAutomaticRecoveryIntent(recoveryTurnId, effectiveParams.error, downshiftRejection)) return;
        }
        // 服务过载(模型容量不足)时接管重投：translator 命中 capacity 才回调，
        // 拿到进度就把错误透成非终止状态，本函数随后跳过 Done 收口。
        let turnReplayRetryScheduled = false;
        const errorEventQueue = {
          ...eventQueue,
          push(ev: AgentEvent): boolean {
            if (ev.type === 'error' && isTerminalAgentErrorEvent(ev)) {
              const data = ev.data as { reason?: unknown; message?: unknown };
              recordRejectedContext(data?.reason, data?.message);
              const unsettledUsage = takeUnsettledTurnUsage(effectiveParams.turnId || currentTurnId || undefined);
              if (unsettledUsage && ev.data && typeof ev.data === 'object') {
                return eventQueue.push({
                  ...ev,
                  data: { ...(ev.data as Record<string, unknown>), usage: unsettledUsage },
                });
              }
            }
            return eventQueue.push(ev);
          },
        } as AsyncQueue<AgentEvent>;
        translateErrorNotification(effectiveParams, errorEventQueue, {
          rt: translatorRt,
          log,
          previousCompactionModelRejection: downshiftRejection,
          onSamplingAttemptFailed: () => assistantReplyByTurn.delete(effectiveParams.turnId),
          onCapacityRetry: ({ errorStatus, turnId: retryTurnId }) => {
            if (!reconnectStallCapacitySignal) {
              handleObservedUpstreamCapacity(
                {
                  code: 'server_overloaded',
                  ...(errorStatus !== undefined ? { status: errorStatus } : {}),
                  observedAt: Date.now(),
                },
                { turnId: retryTurnId ?? currentTurnId, emitNotice: false },
              );
            }
          },
          tryTakeOverOverload: () => {
            // 只接管 app-server 本来就不重试的容量拒绝(原始 willRetry !== true)。
            // TurnRetryTracker 把持续 retry 升级成终态的那条路径不接管：那说明
            // daemon 已经重试很久仍不行，我们再叠一层退避重投属于双层重试。
            if (params.willRetry === true) return null;
            const progress = scheduleTurnReplayRetry(effectiveParams.turnId || currentTurnId);
            if (progress) turnReplayRetryScheduled = true;
            return progress;
          },
          tryTakeOverTerminalRateLimit: () => {
            // willRetry=true 仍归 daemon 自己退避，绝不叠第二层。这里只接它已经明确
            // 耗尽内部 retry budget 的终态 429；usageLimitExceeded 由判定器排除。
            const errTag = codexErrorInfoTag(effectiveParams.error?.codexErrorInfo);
            if (
              params.willRetry === true ||
              errTag === 'cyberPolicy' ||
              errTag === 'misalignmentPolicyViolation' ||
              isCodexAccessRejectedError(effectiveParams.error, downshiftRejection)
            ) {
              return null;
            }
            const rawMessage = effectiveParams.error?.message ?? '';
            if (isProviderSafetyRefusalError(rawMessage)) return null;
            const signals = extractNonSecretErrorSignals(rawMessage);
            if (
              !isTerminalRateLimitRetryExhaustion(
                rawMessage,
                signals.errorStatus,
                effectiveParams.error?.codexErrorInfo,
              )
            ) {
              return null;
            }
            const deadTurnId = effectiveParams.turnId || currentTurnId;
            if (!deadTurnId || inFlightStarts.size > 0) return null;
            const progress = scheduleTurnReplayRetry(
              deadTurnId,
              TERMINAL_RATE_LIMIT_RETRY_POLICY,
            );
            if (progress) turnReplayRetryScheduled = true;
            return progress;
          },
        });
        // 与 translator 的 terminal 判定保持一致：willRetry=false 或缺省都视为终态。
        if (!isTerminalError) return;
        const terminalTurnId = effectiveParams.turnId || currentTurnId;
        if (turnReplayRetryScheduled) {
          // 死掉的 turn **必须**落墓碑：app-server 随后还会为它发正常的
          // turn/completed(failed)，没有墓碑 handleTurnCompleted 就会 emit terminal
          // error + done，把 UI 与 goal turn 直接收口，我们刚透出的非终止重试状态
          // 白费。重投会开出新的 turn id，不受这块墓碑影响。
          if (terminalTurnId) terminalErroredTurnIds.add(terminalTurnId);
          // **刻意不推任何 status**：renderer 的 handleStreamEvent 会在每个非 error
          // 事件上清掉 recoverableError，紧跟其后的 status 会立刻把刚透出的本地化
          // 「模型服务繁忙，正在自动重试（N/M）」横幅冲掉（review #844 codex P1）。
          // 会话状态本来就还是 running（没推 Done），退避期间的用户可见提示由那条
          // 非终止 error 横幅承担。
          return;
        }
        if (terminalTurnId) {
          terminalErroredTurnIds.add(terminalTurnId);
          dismissPendingUserInputForTurn(terminalTurnId, 'turn_failed');
          clearActiveToolContextsForTurn(terminalTurnId);
        }
        stopActiveRolloutPlanFallback();
        isTurnInFlight = false;
        currentTurnId = null;
        if (!wasTurnRunning) return;
        // 没接管(预算耗尽 / 已有产出 / 非容量错误)且这一轮确实在跑 → 下面推 Done 收口。
        // 同上: 收口即撤销重投资格, 否则延后标记会在别的 start settle 时补排。
        revokeOverloadRetryOnTerminalSettle('terminal error notification');
        // yield claim 让 isTurnRunning() 在 SDK turn 结束后仍为 true。transport
        // 路径在订阅作废时已经结算；非 transport 的终态 error 同样会推 Done,
        // 若不在这里同步取消, UI 已失败而后续 send 仍被 SESSION_RUNNING 拒绝。
        cancelActiveYieldContinuation('terminal error');
        eventQueue.push({
          type: 'status',
          data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
          source: 'codex',
        });
      },
      commandExecutionApproval,
      fileChangeApproval,
      mcpServerElicitation,
      permissionsApproval,
      serverRequestResolved: handleServerRequestResolved,
      requestUserInput,
      dynamicToolCall,
    };
    try {
      assertCurrentHost('thread subscription');
      subscription = host.subscribeThread(threadId, handlers, threadOwner);
    } finally {
      releaseHostBindingLeaseIfNeeded();
    }

    function resubscribeAfterTransportErrorIfNeeded(): void {
      if (!subscriptionInvalidatedByTransport) return;
      assertCurrentHost('resubscribe');
      subscription = host.subscribeThread(threadId, handlers, threadOwner);
      subscriptionInvalidatedByTransport = false;
    }

    async function closeSessionHandle(
      opts: { retireHostOnCleanupFailure?: boolean } = {},
    ): Promise<void> {
      if (closed) {
        if (subscription && !await releaseCurrentThreadSubscription('retry failed task cleanup', {
          retireHostOnFailure: false, closeHandleOnFailure: false,
        })) throw new Error('Codex task cleanup remains unconfirmed');
        return;
      }
      closed = true;
      mcpRecoveryAbort?.abort();
      finishManualCompact(new Error('Codex session closed during compaction'));
      cancelInteractionContinuation('session_closed', true);
      translatorRt.samplingSegments.clear();
      resetCodexGenerationTiming(translatorRt);
      clearReconnectStall();
      try { unsubscribeUpstreamCapacity?.(); } catch { /* ignore */ }
      unsubscribeUpstreamCapacity = null;
      resetUpstreamIdleForTurnEnd();
      unregisterCodexMcpContext(threadId);
      unregisterDescendantCodexMcpContexts();
      closeCodexMcpInstance();
      activeToolContexts.clear();
      approvalDenials.clear();
      completedActiveToolTurns.clear();
      capabilitySelectionTextByTurnId.clear();
      capabilitySelectionTextByThreadId.clear();
      descendantParentThreadByThreadId.clear();
      rootTurnIdByDescendantThreadId.clear();
      terminalDescendantTurnIds.clear();
      descendantUsageStateByThread.clear();
      // 会话收口后子代理卡不再有消费者。清状态**之前**必须先把仍在跑的卡收成终态:
      // 之后后代通知永远不会再到,只清内部状态会让渲染端一直留着最后一帧 running,卡片
      // 永久转圈(review)。
      for (const update of subagentLiveCards.drainRunningForShutdown()) emitSubagentCardUpdate(update);
      subagentLiveCards.clear();
      // close 时 buffer 里可能还有等对账的挂起请求 (codex R17 P2):
      // 统一按拒绝释放, 否则 handler 永远悬挂, dispatchServerRequest
      // 永不返回, server 侧请求卡死。
      discardYieldContinuationClaims('session closed');
      abandonBufferedTurns('session closed');
      abandonPendingCapabilitySteers();
      // 把挂起的 approval 强制 deny + emit interaction_dismissed (UI 关 dialog),
      // 否则 server 那边没回 response 会卡; UI 上的 PermissionPrompt 也会留尸
      try { dismissAllPending('session_closed', 'deny'); } catch (e) { log.warn('dismissAllPending threw', { error: String(e) }); }
      try { dismissAllPendingUserInput('session_closed'); } catch (e) { log.warn('dismissAllPendingUserInput threw', { error: String(e) }); }
      try { clearAllPendingUserInputInteractions(); } catch (e) { log.warn('clear pending user input threw', { error: String(e) }); }
      try { stopActiveRolloutPlanFallback(); } catch (e) { log.warn('stop rollout plan fallback threw', { error: String(e) }); }
      // 挂起的过载重投计时器必须清掉：否则会话已关，计时器到点仍会对已释放的
      // thread 发 turn/start（assertCurrentHost 会抛，但那是在无人接收的
      // setTimeout 回调里，白留一次失败与一条误导日志）。
      try { discardOverloadRetry('session_closed'); } catch (e) { log.warn('cancel overload retry threw', { error: String(e) }); }
      const released = await releaseCurrentThreadSubscription('session close subscription release', {
        retireHostOnFailure: opts.retireHostOnCleanupFailure ?? true,
        closeHandleOnFailure: false,
      });
      flushUnsettledTurnUsageReceipt(currentTurnId ?? undefined);
      try { eventQueue.end(); } catch (e) { log.warn('eventQueue.end threw', { error: String(e) }); }
      if (!released) throw new Error('Codex task cleanup remains unconfirmed');
    }
    // ── AgentSessionHandle ──────────────────────────────────────────────────
    const requestUserInterrupt = (turnId: string) => {
      let cancelTools: (() => void) | undefined;
      try {
        if (sid && opts.sessionInstanceId) {
          cancelTools = this.deps.prepareCodexMcpToolCancellation?.({
            sessionId: sid, sessionInstanceId: opts.sessionInstanceId, threadId,
          });
        }
      } catch { log.warn('Could not capture Codex MCP calls for user stop'); }
      return host.request(Method.TurnInterrupt, { threadId, turnId }).then(result => {
        // The ACK is a definite stop signal. Do not wait for tool completion or retry.
        try { cancelTools?.(); } catch { log.warn('Could not cancel Codex MCP calls after user stop'); }
        return result;
      });
    };

    const handle: AgentSessionHandle = {
      disabledSkillPaths: disabledSkillSnapshot,
      getAutoReviewOwner: () => currentApprovalConfig().approvalsReviewer === 'auto_review' ? 'native' : 'cindy',
      reviewAutoPermissionAction: async (action) => {
        const decision = await reviewAutoAction(action);
        if (decision.unavailable) autoReviewUnavailableNotice.notify(decision);
        return decision;
      },
      get id() { return sdkSessionId ?? '<pending>'; },
      agentKind: 'codex',
      get model() { return mutableModel; },
      get appliedHostedStartupSelection() { return appliedHostedStartupSelection; },
      async applyHostedRuntimeSelection(model, { providerId, effort, fastMode }) {
        if (reviewMode || manualCompact || (fastMode && opts.fastModePolicy?.isAllowed() === false)
          || await modelSwitchRequiresRebuild(model, { providerId })) {
          throw new Error('Codex cannot apply the selection on the current native thread');
        }
        const nativeEffort = effort === null ? undefined : clampEffortForCodex(model, effort);
        if (effort !== null && nativeEffort !== effort) throw new Error('Codex cannot apply the requested effort');
        const applied = await applyHostedThreadSettings({
          model,
          effort: nativeEffort ?? 'none',
          serviceTier: fastMode === 'ultrafast' ? 'ultrafast' : fastMode ? 'fast' : null,
        });
        if (applied.effort === effort && applied.fastMode === fastMode) {
          mutableCatalogModel = model;
          mutableProviderId = providerId;
          mutableModel = applied.model;
          mutableEffort = applied.effort;
          hasSelectedEffort = applied.effort !== null;
          refreshCodexAutoReviewerRoute(threadId);
        }
        return applied;
      },
      get codexProxyActive() { return hostUsesCodexProxy; },
      get codexHostKey() { return currentHostKey; },
      get codexThreadModelProviderId() { return codexThreadModelProviderId; },
      get codexThreadMayHaveRollout() { return threadMayHaveRollout; },
      get codexCindyRemoteCompactionCompatible() {
        return cindyProviderRemoteCompactionCompatible;
      },
      get codexProductPromptDelivery() { return codexProductPromptDelivery; },

      validateSendOptions(sendOpts: SendOptions) {
        if (sendOpts.toolsDisabled && (!host.isCodexProxyActive() || !textOnlyPolicyCleanups.has(threadId))) {
          throw new Error('Host text-only turns require an active Codex request policy proxy.');
        }
        if (
          sendOpts.turnPermissionPolicy &&
          mutablePermissionMode === 'bypassPermissions' &&
          // Internal continuations belong to the turn the owner just took over.
          // New externally supplied policy turns still undergo normal admission.
          !(sendOpts as CodexInternalSendOptions)[CODEX_INTERNAL_CONTINUATION] &&
          !(sendOpts as CodexInternalSendOptions)[CODEX_INTERACTION_CONTINUATION]
        ) {
          throw new TurnPermissionPolicyUnsupportedError(
            'codex',
            mutablePermissionMode,
          );
        }
      },

      async send(message: UserMessage, sendOpts?: SendOptions) {
        if (manualCompact) throw new Error('Cannot send while Codex is compacting');
        if (rejectClosedOrCancelledSend(sendOpts, 'before start')) {
          return;
        }
        const internalOpts = sendOpts as CodexInternalSendOptions | undefined;
        const yieldAttempt = internalOpts?.[CODEX_YIELD_CONTINUATION];
        const isContinuation = internalOpts?.[CODEX_INTERNAL_CONTINUATION] === true
          || internalOpts?.[CODEX_INTERACTION_CONTINUATION] === true;
        const nextToolsDisabled = isContinuation ? activeToolsDisabled : sendOpts?.toolsDisabled === true;
        if (handle.isTurnRunning?.() && activeToolsDisabled !== nextToolsDisabled) {
          throw new Error('Cannot change the tool policy while a Codex turn is active.');
        }
        if (yieldAttempt == null && internalOpts?.[CODEX_INTERNAL_CONTINUATION] !== true) {
          cancelActiveYieldContinuation('new send');
          yieldContinuationProductFailed = false;
        }
        // 用户开启新 turn = 旧重连序列作废；deadline 不得跨 turn 误伤新请求。
        clearReconnectStall();
        if (sendOpts) handle.validateSendOptions?.(sendOpts);
        activeTurnPermissionPolicy = sendOpts?.turnPermissionPolicy ?? null;
        activeToolsDisabled = nextToolsDisabled;
        const capabilitySelectionText =
          (sendOpts as CodexInternalSendOptions | undefined)?.[
            CODEX_INHERITED_CAPABILITY_SELECTION
          ] ?? sendOpts?.[INHERITED_CAPABILITY_SELECTION] ?? userMessageText(message.content);
        assertCurrentHost('turn/start');
        resubscribeAfterTransportErrorIfNeeded();
        // 新 turn 总是携带当前 (可能已收紧的) 策略, 上一轮残留的延迟中断标记
        // 不得误伤本 turn (典型: 上次 turn/start 终失败, 标记未被 id 到达点消费)。
        pendingTightenInterrupt = false;
        pendingWritableRootRevocationInterrupt = false;
        // 上一 send 周期的墓碑一并清空 (仅用于拦本周期内抢跑的终态)。
        turnsCompletedBeforeStartResp.clear();
        // 用户发新消息 = 上一轮的过载重投彻底作废(它要重投的是旧消息)。
        // 这里也是**唯一**重置重投预算的地方，见 turnStarted 的说明。
        discardOverloadRetry('new send');
        // 压缩风暴计数按用户消息归零: 每条消息都重新获得一次完整的判定机会, 熔断
        // 过一次不会让后续消息一压就断; 反过来病因没解决时也只要几轮就会再次熔断。
        compactionStormTracker.reset();
        // 产出记账不需要按 send 归零: 它按 turn id 存, 新一轮读的是新 turn 的账。
        // 早先的标量要在这里清, 是因为"新 turn 的响应 / 容量错误先于它的 turnStarted
        // 到达"时会读到上一个 turn 的状态(review #844 codex P1); 按 id 记账后这类乱序
        // 不再影响判定, 也不会再被别的 turn(含被 Stop 的旧 send 的孤儿)污染。
        const mySendGen = ++sendGeneration;
        isTurnStartPending = true;
        if (!isContinuation) resetCodexSpeed(translatorRt);
        usageTracker.beginTurn();
        settledTurnSegmentIds.clear();
        log.debug('send ▶ user message', {
          model: mutableModel,
          effort: mutableEffort,
          permissionMode: mutablePermissionMode,
          serviceTier: serviceTierState.value ?? null,
          threadId,
          logTitle: sendOpts?.logTitle,
        });
        // turn-start status: 抽样 recurring + one-shot 引导 (含阶梯 pity 保底)。
        // 命中 one-shot 时推进展示次数, 并清 pity 计数让下一档保底独立累计。
        const turnStartPick = pickTurnStartStatus(sendOpts?.userName, oneShotTipState);
        if (turnStartPick.oneShotId) {
          const id = turnStartPick.oneShotId;
          oneShotTipState.displayed.set(id, (oneShotTipState.displayed.get(id) ?? 0) + 1);
          oneShotTipState.pity.delete(id);
        }
        lastStatusText = turnStartPick.text;
        publishedLiveRate = false;
        lastUsageRefreshAt = Date.now();
        eventQueue.push({
          type: 'status',
          data: {
            status: turnStartPick.text,
            ...liveUsageSnapshot(),
            isRunning: true,
          },
          source: 'codex',
        });

        // Phase 3: 把 mutable 配置每 turn 透传 — server 接受 per-turn 覆盖。
        // **关键**: 无引用目录时用 sandboxPolicy: SandboxPolicy；有引用目录时继承
        // thread/start / thread/resume 已激活的 named permissions profile。profile
        // selector 不能在 turn/start 重复发送，见 ensureWorkspacePermissionProfileForNextTurn。
        // effort 同理: 协议层只能在 turn/start 透传 (v2.rs:5800), thread/start 不接;
        // 用户在 session 创建时选的 effort 也是靠 first turn/start 这里传过去才生效。
        let turnWorkspaceConfig: ReturnType<typeof currentTurnWorkspaceConfig>;
        let turnThreadWorkspaceConfig: ReturnType<typeof currentThreadWorkspaceConfig>;
        let turnThreadProfileFingerprint: string | null;
        try {
          const contextRefresh = ensureContextLimitForNextTurn(sendOpts?.signal);
          if (contextRefresh) await contextRefresh;
          const profileRefresh = ensureWorkspacePermissionProfileForNextTurn(sendOpts?.signal);
          if (profileRefresh) await profileRefresh;
          const environmentRepair = repairHostedEnvironmentIfDisconnected();
          if (environmentRepair) await environmentRepair;
          const helperRecovery = isContinuation ? null : ensureExpectedMcpForNextTurn(sendOpts?.signal);
          if (helperRecovery) await helperRecovery;
          turnWorkspaceConfig = currentTurnWorkspaceConfig();
          // A stale-daemon retry must hydrate the exact thread-level profile
          // that matches this turn, not mutable settings changed while the
          // original turn/start RPC was pending.
          turnThreadWorkspaceConfig = currentThreadWorkspaceConfig();
          turnThreadProfileFingerprint = currentWorkspacePermissionProfileFingerprint();
        } catch (e) {
          isTurnStartPending = false;
          endPlanCycleAfterPreStartFailure('workspace permission profile refresh failed');
          flushDeferredTerminalTurnCompletionsIfIdle();
          if (e instanceof TurnDispatchRejectedError) throw e;
          rejectIfCancelled(sendOpts, 'send');
          const message = `Failed to restore Codex workspace permissions: ${String(e)}`;
          log.error('workspace permission profile refresh failed', { error: String(e), threadId });
          // Yield continuation owns its product terminal. Emitting here would
          // duplicate the later yield-continuation-start-failed events.
          if (yieldAttempt == null && !internalOpts?.[CODEX_INTERACTION_CONTINUATION]) {
            eventQueue.push({
              type: 'error',
              data: { message, isTerminal: true },
              source: 'codex',
            });
            eventQueue.push({
              type: 'status',
              data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
              source: 'codex',
            });
          }
          if (sendOpts?.throwOnStartFailure) throw new Error(message);
          return;
        }
        const { approvalPolicy, approvalsReviewer } = turnWorkspaceConfig;
        // 记录本 turn 是否由无人值守策略发射。普通降级路由显式使用 user reviewer,
        // 与 Ask 权限等价；policy turn 则以 untrusted + read-only 发射，并由 host
        // 自动接受非强制回调，仍属于无人值守执行。
        turnLaunchedUnattended =
          approvalPolicy === 'never' ||
          approvalsReviewer === 'auto_review' ||
          (activeTurnPermissionPolicy !== null && mutablePermissionMode === 'auto');
        if (!turnLaunchedUnattended) {
          pendingTightenInterrupt = false;
        }
        let turnInput: TurnStartParams['input'];
        try {
          turnInput = await toTurnInput(
            withLibraryNativeReadContext(message.content, mutableLibraryRoot, mutableExtraDirs),
            sendOpts?.[PINNED_SKILL_INVOCATION],
            sendOpts?.[AUTO_REVIEW_SOURCE_CONTENT],
            sendOpts?.[SELECTED_CODEX_SKILL],
          );
        } catch (e) {
          isTurnStartPending = false;
          flushDeferredTerminalTurnCompletionsIfIdle();
          throw e;
        }
        if (rejectClosedOrCancelledSend(sendOpts, 'after input preparation')) {
          isTurnStartPending = false;
          abandonBufferedTurns('send cancelled after input preparation');
          flushDeferredTerminalTurnCompletionsIfIdle();
          return;
        }
        const autoReviewIntent = (sendOpts as CodexInternalSendOptions | undefined)?.[
          CODEX_AUTO_REVIEW_INTENT
        ];
        // A detached answer is applied immediately, including revocations while waiting
        // for a yielded tool. Reusing that exact snapshot is not a second user input.
        // Intervening input or a different authority still requires a fresh transition.
        if (
          autoReviewIntent !== currentAutoReviewIntent
          || JSON.stringify(currentAutoReviewAuthority ?? null) !== JSON.stringify(autoReviewContext() ?? null)
        ) {
          setAutoReviewIntent(autoReviewIntent ?? appendAutoReviewUserIntent(priorAutoReviewIntent(), message.content, sendOpts), { authority: autoReviewContext() }, isAutoReviewNewUserInput(sendOpts));
        }
        assertCurrentHost('turn/start');
        // 本条消息的计划意图:sendOpts.planMode 是点击发送瞬间的快照(排队行透传),
        // 权威于 agent 当前武装态;undefined 走旧语义(消耗武装态)。一次性语义:
        // 消耗时 emit plan_mode_changed 让 UI 勾选熄灭;显式 false(排队普通消息后
        // 用户重新勾选)不消耗武装态。修订 turn 由 runPlanReviewFlow 内部 send
        // (无 planMode 快照), planCycleActive 仍在 → 继续携带 plan。
        const explicitNormalTurn = sendOpts?.planMode === false;
        const requestedPlanTurn = sendOpts?.planMode ?? mutablePlanMode;
        const continuePlanCycleThisTurn = planCycleActive && !explicitNormalTurn;
        if (requestedPlanTurn) {
          planCycleActive = true;
          if (mutablePlanMode && sendOpts?.planMode !== false) {
            mutablePlanMode = false;
            eventQueue.push({ type: 'plan_mode_changed', data: { enabled: false }, source: 'codex' });
          }
        }
        // sticky 语义要求进过 plan 的线程后续持续复位, 见 collaborationModeForTurn。
        const collaborationMode = collaborationModeForTurn(requestedPlanTurn, continuePlanCycleThisTurn);
        const turnStartsInPlanMode = collaborationMode?.mode === 'plan';
        const turnParams: TurnStartParams = {
          threadId,
          input: turnInput,
          ...turnWorkspaceConfig,
          effort: currentWireEffort(),
          // 强制 reasoning summary='auto' — 不依赖用户 ~/.codex/config.toml 写没写
          // model_reasoning_summary, 让 thinking 文本在所有用户机器上一致流式出。
          // (v2.rs:5801-5803 turn/start 的 summary 会 override server config)
          summary: 'auto',
          ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
          ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
          ...(collaborationMode ? { collaborationMode } : {}),
        };
        // 这一 turn 的用量按这里发出去的 (provider, model) 归属上下文窗口 —— 之后 setModel
        // 立即改这两个值也不会串到还在产出的本 turn (见 activeTurnModel / capContextWindow)。
        activeTurnModel = mutableCatalogModel;
        activeTurnWireModel = turnParams.model;
        activeTurnContextLimit = effectiveThreadContextWindow(appliedContextLimit);
        activeTurnCompactionPct = currentCompactionPct() ?? 90;
        activeTurnProviderId = mutableProviderId;
        const markTurnConfigAccepted = (): void => {
          threadMayHaveRollout = true;
          if (turnParams.collaborationMode?.mode === 'plan') {
            threadTouchedPlanMode = true;
            planModeDefaultMarkerNeeded = true;
            return;
          }
          if (turnParams.collaborationMode?.mode === 'default') {
            threadTouchedPlanMode = true;
            if (turnParams.collaborationMode.settings.developer_instructions === null) {
              planModeDefaultMarkerNeeded = false;
            }
          }
        };
        // A sandboxPolicy overrides the thread-local profile. Invalidate before
        // the request crosses the acceptance boundary: the peer can accept the
        // turn even if the local transport loses the response.
        if ('sandboxPolicy' in turnWorkspaceConfig) {
          workspacePermissionProfileActive = false;
          workspacePermissionProfileFingerprint = null;
        }
        // After turn/start is attempted, resume before ever replacing this
        // thread. Only an explicit "no rollout found" proves it stayed unused.
        threadMayHaveRollout = true;
        pendingTurnStartPlanMode = turnStartsInPlanMode;
        // turn/start 失败若是 "thread not found" — 通常 daemon 重启 (sync auth /
        // OOM / 服务器 reboot / 我们主动 pkill) 导致 in-memory thread state 丢失,
        // 但 disk rollout 还在。自动 thread/resume hydrate 回 daemon 然后重 turn/start,
        // 用户体验:透明续聊, 不感知 daemon 重启过。
        //
        // 只动 error path, happy path 完全不变 (规则 19: 不影响 cache hit /
        // 性能 / 准确性 4 指标)。重试只发生在 "thread not found" 字符串匹配时,
        // 普通 LLM 错误 / 超时 / auth 失败照原路径报错。
        const handleTurnStartResp = (resp: TurnStartResponse, ownerSeq: number): void => {
          if (resp.turn?.id) {
            const startEntry = inFlightStarts.get(ownerSeq);
            const pendingAutomaticRecovery = overloadRetry?.pendingAutomaticRecovery;
            if (
              startEntry
              && pendingAutomaticRecovery?.deadTurnId === resp.turn.id
              && startEntry.sendGen === overloadRetry?.sendGen
            ) {
              // completed 已经把该 turn 记为终态，下面不会重新激活；这里仅补权威
              // 归属，供 start finally flush completed 后的一次 HTTP 重投校验。
              turnOriginByTurnId.set(resp.turn.id, {
                usageRoute: startEntry.usageRoute,
                startSeq: ownerSeq,
                sendGen: startEntry.sendGen,
                startedAtMs: startEntry.startedAtMs,
                ...(startEntry.model ? { model: startEntry.model } : {}),
                ...(startEntry.serviceTier !== undefined ? { serviceTier: startEntry.serviceTier } : {}),
              });
            }
            // 缓冲的歧义 started 对账 (codex R9 P2): 本响应确立在飞 RPC 的
            // turnId — 缓冲里 id 一致的是它的合法 started (下方正常激活),
            // 不一致的是失败 RPC 的孤儿 (interrupt + 墓碑, 没人消费)。
            //
            // 但"不是我的"只有在**没有别的 start 在飞**时才等于"是孤儿": Stop 会武装孤儿
            // 守卫, 于是下一轮 send 的 turnStarted 同样先进这个**会话级共享**的缓冲集; 被
            // Stop 的旧 RPC 若是 resolve(而不是 reject)回来, 它照样走到这里, 把新一轮那条
            // 合法 started 当孤儿坐实 —— 墓碑 + interrupt 之后新一轮的响应拒绝激活, 那一轮
            // 永久卡 generating(review #844 codex P1, 与隔离路径同源)。
            //
            // 非唯一权威时只做能确定的那一半: 把自己的 id 从缓冲里摘掉(否则 stale 闸会继续
            // 忽略它已激活 turn 的事件), 其余留给仍在飞的那些 start 去对账。
            if (bufferedOrphanTurnIds.size > 0) {
              const wasBuffered = bufferedOrphanTurnIds.has(resp.turn.id);
              const soleAuthority = !hasOtherInFlightStart(ownerSeq);
              if (!soleAuthority) {
                bufferedOrphanTurnIds.delete(resp.turn.id);
                log.debug('turn/start response is not the sole reconciler — leaving other buffered turns', {
                  acceptedTurnId: resp.turn.id,
                  remaining: [...bufferedOrphanTurnIds],
                  threadId,
                });
              }
              for (const bufferedId of soleAuthority ? bufferedOrphanTurnIds : []) {
                if (bufferedId === resp.turn.id) continue;
                terminalErroredTurnIds.add(bufferedId);
                // 孤儿的事件队列整队丢弃 (greptile R11 P1) — 任何事件都不得
                // 渲染到 / 收口本次 send; 挂起的审批/输入请求按拒绝释放
                // (codex R12 P1)。
                bufferedTurnEventQueues.delete(bufferedId);
                settleBufferedTurnReconcile(bufferedId, false);
                log.warn('buffered turnStarted proven orphan by turn/start response — interrupting', {
                  turnId: bufferedId,
                  acceptedTurnId: resp.turn.id,
                  threadId,
                });
                if (threadId) {
                  host.request(Method.TurnInterrupt, { threadId, turnId: bufferedId }).catch((e2: unknown) => {
                    log.warn('buffered orphan turn interrupt failed (best-effort)', {
                      turnId: bufferedId,
                      error: e2 instanceof Error ? e2.message : String(e2),
                    });
                  });
                }
              }
              if (soleAuthority) bufferedOrphanTurnIds.clear();
              if (wasBuffered) {
                // 合法 started 曾被缓冲: 补做 turnStarted 正常路径被跳过的
                // per-turn 状态重置 (与 turnStarted handler 同款)。
                proposedPlanText = null;
                translatorRt.lastAuthErrorKey = null;
                translatorRt.networkRetryNotice = null;
                turnRetryTracker.reset();
              }
            }
            // turn/start 成功后孤儿守卫**保持**, 不解除 (codex R14 P1): 失败
            // RPC 的孤儿证据 (turnStarted/error/completed) 可能任意晚才到 —
            // 解除后迟到的孤儿 started 在 currentTurnId===null 窗口会被正常
            // 激活成假 running (会话永久卡)。守卫保持下: 未知 id 的迟到
            // started 按孤儿墓碑 + interrupt; 合法 turn 的 started 由
            // currentTurnId 匹配 (重复 started 幂等) 或 buffered 对账放行,
            // 不受影响。守卫在 RPC 失败路径 (4413) 已把在飞 buffer 坐实孤儿,
            // 语义依然自洽。
            // 墓碑: 该 turn 的终态已抢在本响应之前到达 (典型: 收紧补中断后
            // turnCompleted(interrupted) 先回), 不得重新置活, 否则会话卡 running。
            const alreadyCompleted = turnsCompletedBeforeStartResp.has(resp.turn.id);
            // The app-server's response is the first authoritative proof of the
            // tier it accepted.  Calibrate the per-turn origin before replaying
            // any notifications that arrived while turn/start was in flight;
            // otherwise a buffered tokenUsageUpdated can be priced with the
            // requested Fast tier even when the server downgraded the turn.
            if (Object.hasOwn(resp, 'serviceTier')) {
              const acceptedServiceTier = normalizeServiceTier(resp.serviceTier) ?? null;
              const startEntry = inFlightStarts.get(ownerSeq);
              if (startEntry) startEntry.serviceTier = acceptedServiceTier;
              const origin = turnOriginByTurnId.get(resp.turn.id);
              if (origin) origin.serviceTier = acceptedServiceTier;
              serviceTierState.value = acceptedServiceTier;
              log.debug('turn/start response serviceTier', {
                turnId: resp.turn.id,
                serviceTier: serviceTierState.value,
                fastMode: fastModeFromServiceTier(serviceTierState.value),
                note: 'serviceTier calibrated before buffered turn replay',
              });
            }
            // 强退守卫 (Greptile P1 on #1720): hostForcedRetire 已把本会话终态收口
            // (eventQueue.end), 迟到的 turn/start 成功响应不得重新激活。正常流程里
            // client.close() 会 reject 挂起 RPC 且 quarantine 已在 adoptUnidentifiedDeadTurn
            // 落墓碑, 这里再显式挡一道, 不依赖那些间接语义 —— 否则 currentTurnId /
            // isTurnInFlight 复活后事件队列已 end, 上层 busy 永久卡死。
            if (!alreadyCompleted && !terminalErroredTurnIds.has(resp.turn.id) && !sessionHostForceRetired) {
              // The app-server has now acknowledged which turn owns this
              // input. Bind explicit source selection before buffered tool
              // requests are released, and never on a pre-accept failure.
              bindRootCapabilitySelection(
                resp.turn.id,
                capabilitySelectionText,
              );
              // 权威归属: 这个 turn 由本次 start 生出, 属于本轮 send。
              const turnModel = startEntry?.model ?? activeTurnModel;
              const turnServiceTier = startEntry?.serviceTier !== undefined
                ? startEntry.serviceTier
                : turnOriginByTurnId.get(resp.turn.id)?.serviceTier;
              turnOriginByTurnId.set(resp.turn.id, {
                usageRoute: startEntry?.usageRoute ?? turnOriginByTurnId.get(resp.turn.id)?.usageRoute ?? activeUsageRoute(),
                startSeq: ownerSeq,
                sendGen: mySendGen,
                startedAtMs:
                  startEntry?.startedAtMs
                  ?? turnOriginByTurnId.get(resp.turn.id)?.startedAtMs
                  ?? Date.now(),
                ...(turnModel ? { model: turnModel } : {}),
                ...(turnServiceTier !== undefined ? { serviceTier: turnServiceTier } : {}),
              });
              activateRootTurn(resp.turn.id);
              currentTurnPlanModeActive = turnStartsInPlanMode;
              pendingTurnStartPlanMode = null;
              startRolloutPlanFallback(resp.turn.id);
              // 合法 buffered turn 激活成功: 挂起的审批/输入请求放行 (走正常
              // UI 流程), 再按到达序重放缓存事件 (greptile R11 P1 +
              // codex R12 P1): 早期 item/usage 不再永久丢失; 队列里若有终态
              // (turn 在缓冲期间已结束), 重放自然收口 send — 不会把尸体 turn
              // 挂成 in-flight 永久卡 generating。重放闭包重进 handler 时
              // buffer 已清空 + currentTurnId 已置, 全部走正常路径。
              settleBufferedTurnReconcile(resp.turn.id, true);
              const replayQueue = bufferedTurnEventQueues.get(resp.turn.id);
              if (replayQueue) {
                bufferedTurnEventQueues.delete(resp.turn.id);
                log.debug('replaying buffered events for accepted turn', {
                  turnId: resp.turn.id,
                  eventCount: replayQueue.length,
                });
                for (const replay of replayQueue) replay();
              }
              // Any claim not consumed by a replayed spawn item is stale residue from a
              // malformed/duplicate queue entry; clear it without touching committed routes.
              discardPendingSpawnLineage(resp.turn.id);
            } else {
              // 未激活 (墓碑): 队列丢弃, 挂起请求按拒绝释放 — 不得穿透。
              bufferedTurnEventQueues.delete(resp.turn.id);
              settleBufferedTurnReconcile(resp.turn.id, false);
            }
            // turn/start 在飞期间权限档或可写根被收紧 → 本 turn 携带的还是旧宽松策略,
            // 拿到 id 立即补中断 (fire-and-forget, 失败仅 warn); turn 已终结则
            // 收紧目的已达成, 消费标记即可, 不再发无意义的 interrupt。
            if (pendingTightenInterrupt || pendingWritableRootRevocationInterrupt) {
              pendingTightenInterrupt = false;
              pendingWritableRootRevocationInterrupt = false;
              if (!alreadyCompleted) void interruptTurnForPermissionTighten(resp.turn.id);
            }
          }
        };
        // 登记本轮的过载重投器。闭包持有 turnParams 与本轮的响应处理逻辑，因此
        // 重投投递的是同一条用户消息、同一套策略，不受期间 mutable 配置变化影响。
        //
        // 刻意**不**复用 happy path 的整段 send 逻辑：`usageTracker.beginTurn()`、
        // turn-start status 抽样、planMode 武装态消耗都是"用户发了一条消息"的
        // 一次性副作用，重投是同一条消息的再次投递，重跑那些会让用量统计与
        // 计划模式状态错乱。
        let continueNativeHistory = false;
        overloadRetry = {
          attempt: 0,
          inputAcceptedInNativeHistory: false,
          automaticRecoveryAttempted: false,
          pendingAutomaticRecovery: null,
          timer: null,
          inFlight: false,
          isCancelled: () => sendOpts?.signal?.aborted === true,
          launchedPermissionMode: mutablePermissionMode,
          ...(turnParams.serviceTier !== undefined ? { serviceTier: turnParams.serviceTier } : {}),
          sendGen: mySendGen,
          deferredCapacityFailure: null,
          disposeSignalWatch: null,
          retry: async (continueHistory = false) => {
            continueNativeHistory ||= continueHistory;
            const state = overloadRetry;
            // 发出前复检：本轮 send 的取消信号在退避等待期间才 abort（coordinator
            // 撤单、上层超时）时不走 handle.abort()，计时器到点仍会把一条已被取消
            // 的消息重新投出去。
            if (closed || !state || state.isCancelled()) {
              log.info('codex overload retry skipped (send already cancelled)', { threadId });
              if (state) settleCancelledOverloadRetry(state, 'cancelled before retry send');
              return;
            }
            assertCurrentHost('turn/start overload retry');
            resubscribeAfterTransportErrorIfNeeded();
            // RPC 在途也算忙（见 isTurnRunning 注释）：计时器已清、turn 未激活的
            // 这段窗口若报 idle，并发 send 会把原消息挤掉。
            state.inFlight = true;
            const retryStartSeq = beginTurnStart(
              state.sendGen,
              capabilitySelectionText,
              state.serviceTier,
            );
            // RPC 是否走完了成功路径。补排延后的容量失败**只能**在成功路径上做:
            // finally 先于外层 state.retry().catch 执行, 若 RPC 已经 reject 却在这里
            // 排上新计时器, 紧随其后的 catch 会推终态 error + Done 收口 UI, 而那个
            // 计时器没人取消 —— 会话已收口, 原消息却在稍后被静默重投并真的执行工具
            // 副作用(review #844 codex P1)。失败路径统一由外层 catch 报终态。
            let rpcSettledOk = false;
            try {
              // 必须带超时：AppServerHost.request 默认不超时，daemon / 远端传输
              // 卡住时这个 RPC 会永久在飞，而 inFlight 被算作忙 → 会话永久卡死
              // 且无人可解（review #844 codex P1）。与正常 turn/start 同款边界。
              const resp = await host.request<TurnStartResponse>(Method.TurnStart,
                { ...turnParams, threadId, ...(continueNativeHistory ? { input: [] } : {}) }, {
                ...criticalThreadRpcOptions(Method.TurnStart),
              });
              // **发出后再复检**：RPC 在途期间 Stop / close / 撤单都拦不住它——
              // 计时器早已清空，cancelOverloadRetry 无从取消；abort() 又因为
              // currentTurnId 仍是 null 而直接返回。此时若照常激活，一个已被用户
              // 撤销的 turn 会真的跑起来并执行命令、改文件。
              // server 侧 turn 已经启动，所以不能只是丢掉响应：落墓碑挡住它的后续
              // 事件，并 best-effort interrupt 把它停掉（与上方孤儿 turn 同款处理）。
              const cancelledMidFlight =
                closed || state.isCancelled() || overloadRetry !== state;
              if (cancelledMidFlight) {
                const staleTurnId = resp.turn?.id;
                log.warn('codex overload retry cancelled while turn/start was in flight', {
                  threadId,
                  turnId: staleTurnId ?? null,
                  closed,
                  aborted: sendOpts?.signal?.aborted ?? false,
                });
                if (staleTurnId) {
                  terminalErroredTurnIds.add(staleTurnId);
                  if (threadId) {
                    host
                      .request(Method.TurnInterrupt, { threadId, turnId: staleTurnId })
                      .catch((e: unknown) => {
                        log.warn('cancelled overload retry interrupt failed (best-effort)', {
                          turnId: staleTurnId,
                          error: e instanceof Error ? e.message : String(e),
                        });
                      });
                  }
                }
                // server 侧 turn 已挡掉, 但逻辑 turn 还得有人收口(同上)。
                settleCancelledOverloadRetry(state, 'cancelled while turn/start was in flight');
                return;
              }
              markTurnConfigAccepted();
              adoptUnidentifiedDeadTurn(resp, retryStartSeq);
              handleTurnStartResp(resp, retryStartSeq);
              rpcSettledOk = true;
            } finally {
              state.inFlight = false;
              if (!rpcSettledOk && overloadRetry === state) {
                state.pendingAutomaticRecovery = null;
              }
              // 注销本次请求(isTurnStartPending 由登记表重算, 不会误清别的请求的状态)。
              endTurnStart(retryStartSeq);
              flushDeferredTerminalTurnCompletionsIfIdle();
              // 在途期间又撞容量、当时被延后的那条失败在这里收尾。只有新 turn 确实
              // 没能激活时才补排（它被落了墓碑、响应因此拒绝激活）；turn 活了就说明
              // 那条错误针对的是别的 turn，不该重排。预算耗尽时必须自己推终态，
              // 否则逻辑 send 永久悬空。
              // 同上: 延后的失败若属于另一轮仍活着的 send, 与本次 RPC 成败无关。
              rescheduleDeferredCapacityFailure(
                overloadRetry ?? state,
                overloadRetry === state ? rpcSettledOk : true,
              );
            }
          },
        };
        // 退避窗口里的取消要**立刻**收口, 不能等计时器到点。isCancelled() 是轮询式的,
        // 只在 retry() 里被读到; 只 abort signal(不走 handle.abort())时, 会话会在剩余
        // 退避里继续 isTurnRunning()===true —— 最多 30s 内后续排队消息全被挡住, 上层
        // 派发闩也不释放(review #844 greptile P1)。
        const armedRetryState = overloadRetry;
        const sendSignal = sendOpts?.signal;
        if (armedRetryState && sendSignal) {
          const onSendAbort = (): void => {
            if (overloadRetry !== armedRetryState) return;
            // 两类要收口的状态:
            //  1. 重投还会发生(退避等待 / RPC 在途 / 失败已延后等补排);
            //  2. 重投已经把一个 turn 跑起来了(计时器已消费、inFlight 已清、
            //     currentTurnId 已置)。这时若直接 return, 取消既不落墓碑也不
            //     interrupt, 那个 turn 会继续执行命令与文件改动
            //     (review #844 greptile P1)。
            // 判据用 attempt > 0 限定在"本轮确实被重投接管过"上: 没发生过重投的
            // 普通 send 里 signal 仍只是**受理前**的取消边界, 语义不变。
            const retryOwnsActiveTurn =
              (armedRetryState.attempt > 0 || armedRetryState.automaticRecoveryAttempted)
              && (currentTurnId !== null || isTurnInFlight);
            if (!overloadRetryPending(armedRetryState) && !retryOwnsActiveTurn) return;
            cancelOverloadRetry('send signal aborted');
            settleCancelledOverloadRetry(armedRetryState, 'send signal aborted');
          };
          sendSignal.addEventListener('abort', onSendAbort, { once: true });
          armedRetryState.disposeSignalWatch = () => {
            sendSignal.removeEventListener('abort', onSendAbort);
          };
        }
        let finalErr: unknown = null;
        // 初始 RPC 在飞期间到达的空 id 容量拒绝只会被"延后"(不排计时器), 由下面的
        // finally 在响应处理完之后补排 —— 保证任一时刻只有一个 turn/start 在飞。
        const initialStartSeq = beginTurnStart(
          mySendGen,
          capabilitySelectionText,
          turnParams.serviceTier,
        );
        let initialStartSettledOk = false;
        /** 本次请求是否已被 Stop / 撤单收口过(条目会在 finally 里删掉, 所以先取出来)。 */
        let initialStartSettledByCancel = false;
        try {
          const resp = await host.request<TurnStartResponse>(Method.TurnStart, turnParams, {
            ...criticalThreadRpcOptions(Method.TurnStart),
          });
          markTurnConfigAccepted();
          adoptUnidentifiedDeadTurn(resp, initialStartSeq);
          // yield continuation 带 throwOnStartFailure + AbortSignal: 取消检查会
          // 抛, 不能把墓碑/interrupt 写在 return 后面。先隔离已被 server 接受
          // 的 turn, 再让取消检查抛/返回, 迟到的 turnStarted 才会撞墓碑。
          isolateCancelledTurnStart(resp, sendOpts, 'after turn/start');
          if (rejectClosedOrCancelledSend(sendOpts, 'after turn/start')) {
            return;
          }
          handleTurnStartResp(resp, initialStartSeq);
          initialStartSettledOk = true;
        } catch (e) {
          if (isLocalAcceptBoundaryError(e)) {
            throw e;
          }
          if (/thread not found/i.test(String(e))) {
            log.info('turn/start hit "thread not found" — daemon likely restarted, attempting thread/resume + retry', {
              threadId,
            });
            try {
              // **必须先重 subscribe**: daemon 重启会触发 transport error →
              // host.shutdown() 清空 this.subscribers Map (host.ts:373), 原 subscription
              // 失效。如果不重 subscribe, thread/resume + turn/start retry RPC 都会成功,
              // 但 daemon 推回的 turnStarted / agentMessage / 任何 notification routing
              // 找不到 handler 全部 silent drop, UI 永远转圈 (currentTurnId 从未被 set,
              // isTurnInFlight 永远 false, token 流也没人消费)。
              // 用同一个 handlers 对象 re-subscribe (host.subscribers.set 覆盖语义),
              // 保存当前订阅句柄，确保重建后的关闭路径仍会释放原生线程。
              assertCurrentHost('thread/resume retry subscribe');
              subscription = host.subscribeThread(threadId, handlers, threadOwner);
              const resumeModel = mutableModel;
              const resumeServiceTierGeneration = serviceTierMutationGeneration;
              const resumeParams: ThreadResumeParams = {
                threadId,
                ...(resumeExcludeTurnsSupported ? { excludeTurns: true } : {}),
                cwd: opts.workingDir,
                ...turnThreadWorkspaceConfig,
                ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
                ...(resumeModel && resumeModel !== 'gpt-5' ? { model: resumeModel } : {}),
                ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
                ...(developerInstructions && !useProxyChannel ? { developerInstructions } : {}),
              };
              const resumeResp = await host.request<ThreadResumeResponse>(Method.ThreadResume, resumeParams, {
                ...criticalThreadRpcOptions(),
                threadOwner,
              });
              if (mutableModel === resumeModel && resumeModel === 'gpt-5' && resumeResp.model) {
                mutableModel = resumeResp.model;
                // 与 thread/start 的哨兵解析同理:'gpt-5' 是占位、不是目录条目, 解析出的真实
                // id 才能用来查窗口上限。漏掉这行会让恢复后的 turn 一直按 'gpt-5' 去查(查不到
                // → 不收敛), 这也是本文件第三处哨兵解析, 三处必须一致。
                mutableCatalogModel = resumeResp.model;
              }
              if (
                Object.hasOwn(resumeResp, 'serviceTier') &&
                resumeServiceTierGeneration === serviceTierMutationGeneration
              ) {
                serviceTierState.value = normalizeServiceTier(resumeResp.serviceTier) ?? null;
              } else if (resumeServiceTierGeneration !== serviceTierMutationGeneration) {
                void pushThreadSettings({ serviceTier: serviceTierState.value ?? null });
              }
              turnParams.effort = currentWireEffort();
              if (mutableModel && mutableModel !== 'gpt-5') {
                turnParams.model = mutableModel;
              } else {
                delete turnParams.model;
              }
              // 恢复路径可能把 'gpt-5' 哨兵解析成具体路由模型 —— 重投的 turn 用的是新值,
              // 窗口归属必须跟着改写走, 否则查不到目录条目、沿用 app-server 的基础模型窗口。
              activeTurnModel = mutableCatalogModel;
              activeTurnWireModel = turnParams.model;
              activeTurnContextLimit = effectiveThreadContextWindow(appliedContextLimit);
              activeTurnCompactionPct = currentCompactionPct() ?? 90;
              activeTurnProviderId = mutableProviderId;
              if (serviceTierState.value !== undefined) {
                turnParams.serviceTier = serviceTierState.value ?? null;
              } else {
                delete turnParams.serviceTier;
              }
              if (turnParams.collaborationMode) {
                turnParams.collaborationMode.settings.model = mutableModel;
                turnParams.collaborationMode.settings.reasoning_effort =
                  currentWireEffort() ?? null;
              }
              workspacePermissionProfileActive = 'permissions' in turnThreadWorkspaceConfig;
              workspacePermissionProfileFingerprint = workspacePermissionProfileActive
                ? turnThreadProfileFingerprint
                : null;
              threadMayHaveRollout = true;
              // The stale-daemon path has crossed an explicit app-server
              // execution boundary. Reset all thread cursors before the retry;
              // every thread on the daemon shares the same process-level
              // cumulative usage source.
              resetAcceptedUsageCursors('thread/resume after stale daemon');
              await reportExpectedRuntimeMcpAvailability();
              if (collaborationMode?.mode === 'default') {
                planModeDefaultMarkerNeeded = true;
                if (turnParams.collaborationMode?.mode === 'default') {
                  turnParams.collaborationMode.settings.developer_instructions = null;
                }
              }
              log.info('thread/resume after stale daemon ok, retrying turn/start', { threadId });
              publishModelRequestRetry();
              const resp = await host.request<TurnStartResponse>(Method.TurnStart, turnParams, {
                ...criticalThreadRpcOptions(Method.TurnStart),
              });
              markTurnConfigAccepted();
              adoptUnidentifiedDeadTurn(resp, initialStartSeq);
              isolateCancelledTurnStart(resp, sendOpts, 'after turn/start retry');
              if (rejectClosedOrCancelledSend(sendOpts, 'after turn/start retry')) {
                return;
              }
              handleTurnStartResp(resp, initialStartSeq);
              initialStartSettledOk = true;
            } catch (retryErr) {
              if (isLocalAcceptBoundaryError(retryErr)) throw retryErr;
              log.error('thread/resume + retry turn/start failed', {
                originalError: String(e),
                retryError: String(retryErr),
              });
              finalErr = retryErr;
            }
          } else {
            finalErr = e;
          }
        } finally {
          // 条目即将被删, 先把"已由取消收口"取出来供下面的 finalErr 分支判断。
          const initialStartEntry = inFlightStarts.get(initialStartSeq);
          initialStartSettledByCancel = initialStartEntry?.terminalSettled === true;
          if (
            !initialStartSettledOk
            && overloadRetry?.sendGen === mySendGen
          ) {
            overloadRetry.pendingAutomaticRecovery = null;
          }
          // 先注销本次请求(isTurnStartPending 由登记表重算) —— 无条件置 false 会在两个
          // start 并存时清掉属于**另一个**请求的状态(review #844 codex P1)。注销必须早于
          // flush: 后者按 idle 与否决定是否放行缓存的终态。
          endTurnStart(initialStartSeq);
          pendingTurnStartPlanMode = null;
          flushDeferredTerminalTurnCompletionsIfIdle();
          // 初始 RPC 已 settle → 现在才允许重投计时器排上（顺序见
          // inFlightStarts 的注释）。终失败路径 settledOk 为 false，不补排；那条由下面的
          // discardOverloadRetry + terminal error 收口。
          const armedState = overloadRetry;
          if (armedState) {
            // rpcSettledOk 的本意是"我这次 RPC 失败了, 别在推终态之外再排一个计时器"。
            // 但延后的那条失败可能属于**另一轮仍然活着的** send(它的容量错误在我还在飞时
            // 到达, 于是只被记账): 那一轮的命运与我这次 RPC 成败无关, 用我的失败去压掉它
            // 会让它既不重投也不收口(写本轮回归用例时实测到, review 未提)。
            const ownedByThisSend = armedState.sendGen === mySendGen;
            rescheduleDeferredCapacityFailure(
              armedState,
              ownedByThisSend ? initialStartSettledOk : true,
            );
          }
        }
        if (finalErr) {
          // 容量通知可能先于本次 turn/start 响应到达(协议允许的乱序), 那时重投
          // 计时器已经排上。原始请求随后终失败 → 下面会推 terminal error + Done,
          // UI 与调用方都已按失败处理; 若不把重投一起废掉, 计时器到点会重投一条
          // 已判失败的消息, 副作用在用户看不到的地方执行(review #844 codex P1)。
          // 只废弃**属于本轮**的重投状态: Stop 之后下一轮 send 可能已经装上了自己的
          // overloadRetry, 无条件 discard 会把它连同它记账的延后失败一起清掉 —— 那一轮
          // 于是既不重投也不收口(review #844 codex P1)。
          if (overloadRetry?.sendGen === mySendGen) {
            discardOverloadRetry('original turn/start failed');
          }
          // 计划模式: turn 从未启动就终失败 → 结束半开循环(与 turnCompleted 的
          // failed 分支同语义), 否则 planCycleActive 泄漏, 下一条常规消息仍会
          // 携带 collaborationMode plan(勾选与 chip 早已熄灭, 行为与 UI 脱节)。
          endPlanCycleAfterPreStartFailure('turn/start failed');
          // RPC 级失败(超时/拒绝)不代表 server 没建 turn — daemon 可能已接受
          // turn/start 只是响应没回来。立孤儿守卫: 之后迟到的 turnStarted 不得
          // 重新激活会话 (greptile P1: 已报终态错误的会话又回到 generating)。
          // turnStarted 也可能已先于响应到达并被接受 (started-before-resp 是
          // 协议允许的乱序) — 此时 currentTurnId/isTurnInFlight 已置位, 失败
          // 收口必须把这个活跃 turn 一起收掉; 缓冲的歧义 started 同样坐实成孤儿
          // (greptile R6 P1 + codex R9 P2)。细节见 helper 顶注。
          quarantineTurnsAfterStartFailure('original turn/start failed', {
            ownsSession: sendGeneration === mySendGen,
          });
          log.error('turn/start failed', { error: String(finalErr) });
          // Stop / 撤单已经为这一轮推过终态时不得再推一组: 否则取消被改报成"启动失败",
          // 且 coordinator / 活动状态 / goal 会对同一个 turn 收口两次
          // (review #844 greptile P1)。
          if (initialStartSettledByCancel) {
            log.info('turn/start failure suppressed — this send was already settled by cancel', {
              threadId,
            });
          } else if (yieldAttempt == null && !internalOpts?.[CODEX_INTERACTION_CONTINUATION]) {
            eventQueue.push({
              type: 'error',
              data: { message: `turn/start failed: ${String(finalErr)}`, isTerminal: true },
              source: 'codex',
            });
            eventQueue.push({
              type: 'status',
              data: { status: 'Done', ...usageTracker.snapshot(), isRunning: false },
              source: 'codex',
            });
          }
          if (sendOpts?.throwOnStartFailure) {
            throw new Error(`Codex turn/start failed: ${String(finalErr)}`);
          }
        }
        if (rejectClosedOrCancelledSend(sendOpts, 'before resolving send')) {
          return;
        }
        flushInteractionIdleWaiters();
      },

      async steer(message: UserMessage, sendOpts?: SendOptions) {
        if (manualCompact) throw new Error('Cannot steer while Codex is compacting');
        rejectIfCancelled(sendOpts, 'steer');
        assertCurrentHost('turn/steer');
        if (closed) {
          log.warn('steer called on closed session');
          throw new Error('No active Codex turn to steer: session is closed');
        }
        const steeredTurnId = currentTurnId;
        if (!isTurnInFlight || !steeredTurnId) {
          throw new Error('No active Codex turn to steer');
        }
        // Validate content before steering. `toTurnInput` can touch local
        // files/images; if that fails, leaving the current turn untouched is
        // better than sending a broken 插话.
        const input = await toTurnInput(
          message.content, undefined, sendOpts?.[AUTO_REVIEW_SOURCE_CONTENT], sendOpts?.[SELECTED_CODEX_SKILL],
        );
        rejectIfCancelled(sendOpts, 'steer');
        if (closed) {
          throw new Error('No active Codex turn to steer: session is closed');
        }
        if (!isTurnInFlight || currentTurnId !== steeredTurnId) {
          // Conversion can take long enough for a fast turn to finish. Do not
          // silently route a stale 插话 into a later turn; renderer keeps the
          // original queue/composer content and can retry through the normal path.
          throw new Error('No active Codex turn to steer');
        }
        // 同轮注入(2026-07-12 产品决策,与 Claude 对齐):turn/steer 把消息追加进
        // in-flight turn,不打断当前工作,模型在下一个工具调用边界消化这条输入
        // (与 Codex 官方 CLI 排队消息 "submitted after next tool call" 同语义)。
        // 需要真打断的用户自己点 Stop。挂起的审批 / user-input 不 dismiss——turn
        // 没有被打断,它们仍然有效。
        // (历史:2026-06 曾以「模型继续旧工具计划」为由改成 interrupt+follow-up,
        // 那正是注入语义的预期行为,现按统一产品决策回归注入。)
        // expectedTurnId 是 stale-client 防线:server 端 turn 已结束时会报
        // "no active turn to steer",或在当前已有另一 turn 时报告 expected/found
        // id 不匹配。后者同样是明确的 pre-accept 拒绝,需归一化为 no-active-turn,
        // 让 coordinator fallback 成普通派发,消息不丢。
        log.debug('steer ▶ inject into active turn', {
          threadId,
          turnId: steeredTurnId,
        });
        // turn/steer 的 ack 没有内建超时 (AppServerClient.request 会一直挂等);
        // app-server 卡死 / 不回包时裸 await 会让 steer promise 永久 pending,
        // coordinator 的 steering marker 随之永久残留 —— 后续所有插话点击被静默
        // 吞掉、队列 drain 冻结 (2026-06 用户反馈"插话没反应"的根因之一)。
        // 这里给 ack 加有界等待; abort (Stop / close) 复用 rejectIfCancelled
        // 同款取消文案。
        // ⚠️ turn/steer 是 content-bearing RPC(消息本体随请求送出),与旧
        // turn/interrupt(幂等控制信号)不同,超时后请求无法撤回、结果不确定
        // (review #939 P1):RPC 迟到成功时消息其实已注入当前 turn,而上层已按
        // 失败处理。超时错误 message 携带 'did not acknowledge' 特征,coordinator
        // 据此把该行保留为**暂停队列**交用户决策、不自动重派,堵住"已注入 +
        // turn 结束后队列再发一遍"的重复消费;这里同时给在飞 RPC 挂
        // late-resolution 观察,迟到结果留日志现场。
        assertCurrentHost('turn/steer');
        const capabilitySelectionText = userMessageText(message.content);
        const settleCapabilitySteer = registerPendingCapabilitySteer(
          steeredTurnId,
          capabilitySelectionText,
        );
        let steerRpc: Promise<unknown>;
        try {
          steerRpc = host.request(Method.TurnSteer, {
            threadId,
            input,
            expectedTurnId: steeredTurnId,
          });
        } catch (error) {
          settleCapabilitySteer(false);
          throw error;
        }
        let ackSettled = false;
        let capabilitySteerAccepted = false;
        try {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              cleanup();
              // post-send abort(review #939 第二轮 P2):RPC 已发出,Stop/close
              // 赢在 ack 返回前时结果同样不确定——server 仍可能迟到接受注入。
              // coordinator 的 Stop 语义已把队列置为暂停保留 / 显式清空的用户
              // 可控态,这里留 warn 现场 + 交给下方 late-resolution 观察器,
              // 文案保留 'cancelled before acceptance' 前缀(测试与日志兼容)。
              log.warn('turn/steer aborted while request in flight; delivery uncertain', {
                threadId,
                turnId: steeredTurnId,
              });
              reject(new Error('Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)'));
            };
            const timer = setTimeout(() => {
              cleanup();
              reject(new Error(`Codex turn/steer did not acknowledge within ${STEER_ACK_TIMEOUT_MS}ms`));
            }, STEER_ACK_TIMEOUT_MS);
            const cleanup = () => {
              clearTimeout(timer);
              sendOpts?.signal?.removeEventListener('abort', onAbort);
            };
            if (sendOpts?.signal?.aborted) {
              onAbort();
              return;
            }
            sendOpts?.signal?.addEventListener('abort', onAbort, { once: true });
            steerRpc.then(
              () => {
                cleanup();
                resolve();
              },
              (err) => {
                cleanup();
                reject(err instanceof Error ? err : new Error(String(err)));
              },
            );
          });
          ackSettled = true;
          capabilitySteerAccepted = true;
        } catch (error) {
          if (isExpectedTurnIdMismatchError(error)) {
            // app-server 已明确拒绝该 stale expectedTurnId,消息没有注入其它 turn。
            // 标记 RPC 已 settle,避免把这类确定性拒绝误当成 timeout/abort 在飞请求。
            ackSettled = true;
            throw new Error('No active Codex turn to steer', { cause: error });
          }
          throw error;
        } finally {
          // Only an authoritative ACK may extend this turn's explicit source
          // selection. Requests emitted before that ACK wait on this entry;
          // rejection/timeout/abort releases them against the previous state.
          settleCapabilitySteer(capabilitySteerAccepted);
          if (!ackSettled) {
            // 超时 / abort 后请求仍在飞:迟到成功说明消息已注入但上层已按失败
            // 处理(队列行被暂停保留),留 warn 现场供排查;迟到失败静默吞掉,
            // 防 unhandled rejection。
            steerRpc.then(
              () => {
                // The timeout/abort already released waiting MCP requests
                // against the previous selection. A later authoritative ACK
                // must still update subsequent requests while this turn lives.
                recordAcceptedCapabilitySteer(
                  steeredTurnId,
                  capabilitySelectionText,
                );
                log.warn('turn/steer acknowledged after local timeout/abort; message may already be injected', {
                  threadId,
                  turnId: steeredTurnId,
                });
              },
              () => {},
            );
          }
        }
        // ack 成功 = server 已确认接受注入,消息已进入该 turn 的输入(即使本地
        // 已先收到 turn 终态事件,ack 与终态乱序)。这里必须按**已投递**成功返回
        // (review #939 第二轮 P1)——此前按 NO_ACTIVE_TURN 抛出会让 coordinator
        // fallback 把同一条消息再作为普通 turn 重发,模型消费两次。turn 已死时
        // "steer activeTurn 等不到终态事件"的收口责任在 coordinator 侧:它在
        // accepted 落库后自查 isTurnRunning,已终结则立即合成收口,队列不冻结。
        if (!isTurnInFlight || currentTurnId !== steeredTurnId) {
          log.info('turn/steer acknowledged after local turn end; treated as delivered', {
            threadId,
            turnId: steeredTurnId,
          });
        }
        setAutoReviewIntent(appendAutoReviewUserIntent(priorAutoReviewIntent(), message.content, sendOpts), undefined, isAutoReviewNewUserInput(sendOpts));
      },

      async requestGracefulStop(stopOpts) {
        if (!currentTurnId && interactionContinuation) {
          await handle.abort();
          return;
        }
        const retryState = overloadRetry;
        if (
          retryState &&
          overloadRetryPending(retryState) &&
          settleStoppedOverloadRetry(
            retryState,
            'graceful stop while an automatic retry was pending',
          )
        ) {
          return;
        }
        if (closed || !currentTurnId) throw new Error('No active Codex turn to stop');
        if (skipIfStaleHost('turn/interrupt')) {
          throw new Error('Codex host is stale');
        }
        const turnId = currentTurnId;
        const upstreamIdleRemainingAtStop = captureWatchdogRemainingMs(
          upstreamIdleTimer,
          upstreamIdleRemainingMs,
          upstreamIdleSliceStartedAt,
        );
        const reconnectRemainingAtStop = reconnectStallTurnId === turnId
          ? captureWatchdogRemainingMs(
              reconnectStallTimer,
              reconnectStallRemainingMs,
              reconnectStallSliceStartedAt,
            )
          : null;
        const reconnectGenerationAtStop = reconnectStallTurnGeneration;
        const reconnectErrorStatusAtStop = reconnectStallErrorStatus;
        const reconnectAttemptAtStop = reconnectStallAttempt;
        const reconnectCapacitySignalAtStop = reconnectStallCapacitySignal;
        const reconnectTimeoutBudgetAtStop = reconnectStallTimeoutBudgetMs;
        let watchdogActivityVersionAtStop = 0;
        let watchdogsRestored = false;
        const restoreWatchdogsIfStillRunning = (): void => {
          if (
            watchdogsRestored ||
            closed ||
            !isTurnInFlight ||
            currentTurnId !== turnId ||
            watchdogActivityVersion !== watchdogActivityVersionAtStop
          ) {
            return;
          }
          watchdogsRestored = true;
          if (upstreamIdleRemainingAtStop === null) {
            // turn/start 已受理但 started 通知尚未到达时可能尚未起表；保留原有失败兜底。
            armUpstreamIdle();
          } else {
            restoreUpstreamIdle(upstreamIdleRemainingAtStop);
          }
          // A reconnect notification during the Stop handshake may already
          // have armed a newer episode (including a status-less one). Restore
          // the old diagnosis only together with its actually restored timer.
          if (reconnectRemainingAtStop !== null && !reconnectStallTimer && reconnectStallRemainingMs <= 0) {
            restoreReconnectStall(
              turnId,
              reconnectGenerationAtStop,
              reconnectRemainingAtStop,
              reconnectCapacitySignalAtStop,
              reconnectTimeoutBudgetAtStop,
            );
            if (reconnectStallTurnId === turnId) {
              reconnectStallErrorStatus = reconnectErrorStatusAtStop;
              reconnectStallAttempt = reconnectAttemptAtStop;
            }
          }
        };
        turnInterruptOrigins.set(turnId, { source: 'user-stop' });
        dismissAllPending('turn_interrupted', 'deny');
        dismissPendingUserInputForTurn(turnId, 'turn_interrupted');
        // dismiss 会同步发布本地 interaction 投影；它不是 provider 进展，不能把刚捕获的
        // 剩余 deadline 重置为满额。先让这些本地事件收口，再统一清表并锁存活动代次。
        resetUpstreamIdleForTurnEnd();
        watchdogActivityVersionAtStop = watchdogActivityVersion;
        try {
          const interruptRequest = requestUserInterrupt(turnId);
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              cleanup();
              restoreWatchdogsIfStillRunning();
              reject(new Error('Codex graceful stop confirmation timed out'));
            };
            const cleanup = () => stopOpts?.signal?.removeEventListener('abort', onAbort);
            if (stopOpts?.signal?.aborted) {
              onAbort();
              return;
            }
            stopOpts?.signal?.addEventListener('abort', onAbort, { once: true });
            interruptRequest.then(
              () => {
                cleanup();
                resolve();
              },
              (error) => {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
              },
            );
          });
        } catch (error) {
          restoreWatchdogsIfStillRunning();
          if (turnInterruptOrigins.get(turnId)?.source === 'user-stop') {
            turnInterruptOrigins.delete(turnId);
          }
          throw error;
        }
      },

      async abort() {
        const pendingHelperRecovery = mcpRecoveryPending;
        mcpRecoveryAbort?.abort();
        // Probe RPCs may outlive Stop. Their aborted wait must release the send
        // reservation before abort returns so the next input can start afresh.
        if (pendingHelperRecovery) await pendingHelperRecovery.catch(() => {});
        if (manualCompact) {
          manualCompact.cancelled = true;
          if (manualCompact.turnId) {
            await host.request(Method.TurnInterrupt, { threadId, turnId: manualCompact.turnId });
          }
          return;
        }
        const cancelledInteraction = cancelInteractionContinuation('turn_interrupted', true);
        if (cancelledInteraction) dismissAllPendingUserInput('turn_interrupted');
        const cancelledYield = cancelActiveYieldContinuation('aborted');
        // isolateCancelledTurnStart tombstones an accepted turn whose TurnStart
        // RPC is still pending, and that tombstone swallows interrupted
        // turn/completed. Only then emit an unclaimed cancelled done so Session
        // releases currentTurnAttemptToken. After the RPC has returned,
        // provider interrupted already emits one product Done — synthesizing
        // another here would settle the next attempt.
        if ((cancelledYield && isTurnStartPending) ||
          (cancelledInteraction && (!currentTurnId || isTurnStartPending))) {
          emitCancelledYieldProductDone();
        }
        clearReconnectStall();
        // 用户点 Stop = 明确不想继续这一轮，挂起的过载重投必须一起撤掉。
        // 放在 currentTurnId 判空之前：重投等待期间 turn 已死、currentTurnId 为
        // null，此时正是最需要响应 Stop 的时刻（否则计时器到点又发一个新 turn）。
        const retryState = overloadRetry;
        if (
          retryState &&
          overloadRetryPending(retryState) &&
          settleStoppedOverloadRetry(retryState, 'stopped while an automatic retry was pending')
        ) {
          return;
        }
        discardOverloadRetry('aborted');
        if (closed) return;
        if (currentTurnId) {
          // User intent wins terminal attribution. Keep an explicit marker
          // instead of merely deleting policy provenance so late blocked-item
          // notifications cannot re-arm it before turn/completed arrives.
          turnInterruptOrigins.set(currentTurnId, { source: 'user-stop' });
        }
        dismissAllPending('turn_interrupted', 'deny');
        if (!currentTurnId) return;
        if (skipIfStaleHost('turn/interrupt')) return;
        // 中断已在进行:收 idle 表,别让 watchdog 在收口窗口里再开一次火。
        resetUpstreamIdleForTurnEnd();
        dismissPendingUserInputForTurn(currentTurnId, 'turn_interrupted');
        try {
          await requestUserInterrupt(currentTurnId);
        } catch (e) {
          log.warn('turn/interrupt threw', { error: String(e) });
        }
      },

      getCurrentTurnId() {
        return currentTurnId;
      },

      async close() {
        await closeSessionHandle();
        await retireSingleSessionHost();
      },

      events(): AsyncIterable<AgentEvent> {
        const consumedEventStream = async function* (): AsyncGenerator<AgentEvent> {
          for await (const event of eventQueue) {
            try {
              yield event;
            } finally {
              releaseYieldContinuationEvent(event);
            }
          }
        };
        return consumedEventStream();
      },

      getCodexContextWindowInfo: async () => {
        if (opts.remoteHostId || !this.deps.resolveCodexContextWindowInfo) return null;
        const model = activeTurnModel ?? mutableModel;
        const reportedWindow = lastNativeContextWindow;
        const contextLimit = activeTurnContextLimit;
        const compactRatio = activeTurnCompactionPct / 100;
        try {
          const response = await host.request<{ config?: Record<string, unknown> }>(
            Method.ConfigRead, { includeLayers: false, cwd: opts.workingDir }, { timeoutMs: 5_000 },
          );
          if (!response.config) return null;
          const config = { ...response.config };
          if (contextLimit !== null) {
            config.model_context_window = contextLimit;
            config.model_auto_compact_token_limit = Math.floor(
              contextLimit * compactRatio,
            );
          }
          return await this.deps.resolveCodexContextWindowInfo(
            model, config, reportedWindow, ...(accountSessionHost && sessionCodexHome ? [sessionCodexHome] as const : []),
          );
        } catch { return null; }
      },

      readMcpServerTools: (serverName: string) => readCodexThreadMcpServerTools(
        (method, params, requestOpts) => host.request(method, params, requestOpts),
        threadId,
        serverName,
      ),

      getUsageSnapshot(): UsageSnapshot {
        return liveUsageSnapshot();
      },

      setInteractionResolver(resolver: InteractionResolver) {
        interactionResolver = resolver;
      },

      async requiresModelSwitchRebuild(model, target?: { providerId?: string | null; remoteRuntimeAxes?: RemoteRuntimeAxes }) {
        return (target?.remoteRuntimeAxes !== undefined && unconfirmedHostedSettingsWrite)
          || modelSwitchRequiresRebuild(model, target);
      },

      // ── Phase 3: 运行时切换 (下一 turn 才生效, 内部已是 mutable 闭包) ──
      async setModel(
        newModel: string,
        setOpts?: { providerId?: string | null; contextWindowBudget?: number | null },
      ) {
        if (manualCompact) throw new Error('Cannot switch models while Codex is compacting');
        if (reviewMode) return;
        if (setOpts?.contextWindowBudget !== undefined) {
          mutableContextWindowBudget = setOpts.contextWindowBudget;
        }
        const requiresRebuild = await modelSwitchRequiresRebuild(newModel, setOpts);
        if (manualCompact) throw new Error('Cannot switch models while Codex is compacting');
        if (requiresRebuild) {
          const error = new Error(
            'Codex model switch requires rebuilding the current session handle',
          );
          (error as { code?: string }).code = 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD';
          throw error;
        }
        // provider 可能在 model 不变时单独切换(同一 id 换路由), 所以先记 provider 再做 model 去重。
        // 窗口上限按 (provider, model) 解析, 漏掉这一步会让后续 turn 拿新模型去问旧路由。
        const prevProviderId = mutableProviderId;
        if (setOpts && Object.hasOwn(setOpts, 'providerId')) mutableProviderId = setOpts.providerId;
        if (newModel === mutableModel) {
          if (mutableProviderId !== prevProviderId) {
            autoReviewDecisionCache.clear();
            autoReviewUnavailableNotice.reset();
            autoReviewConfirmUndeliveredNotice.reset();
            refreshCodexAutoReviewerRoute(threadId);
          }
          return;
        }
        const prevModel = mutableModel;
        const prevCatalogModel = mutableCatalogModel;
        log.debug('setModel', { from: mutableModel, to: newModel, providerId: mutableProviderId ?? null });
        // 压缩风暴诊断用 (见 modelSwitchRecord): 首个 from 是 codex 一直拿来算窗口
        // 的那个模型, 后续切换只更新 to; 切回 from 则整条清空 (诱因已消失)。
        // **基准取 prevCatalogModel 而不是 prevModel**: 后者可能已被 server 规范化成
        // 只在 wire 上存在的变体, 与用户选的目录 id 比不相等 —— 详见 modelSwitchRecord。
        // 拿不到目录口径的来源时 (catalog 快照缺失) 不记录: 宁可走不猜原因的兜底文案,
        // 也不要把用户引向一个他点不到的 id。
        const prevSwitchRecord = modelSwitchRecord;
        const switchOrigin = modelSwitchRecord?.from ?? prevCatalogModel;
        modelSwitchRecord =
          !switchOrigin || newModel === switchOrigin
            ? null
            : { from: switchOrigin, to: newModel };
        mutableModel = newModel;
        autoReviewDecisionCache.clear();
        // 换模型 / 换路由可能正好修掉了审阅器不可用的原因;换完又不可用值得再提醒一次。
        autoReviewUnavailableNotice.reset();
        autoReviewConfirmUndeliveredNotice.reset();
        // 用户显式选的一定是目录 id(选择器就是从目录渲染的)。
        mutableCatalogModel = newModel;
        try {
          refreshCodexAutoReviewerRoute(threadId);
          // thread 已启动 → 立即经 thread/settings/update 推给 server (sticky); 未启动则由
          // 首个 thread/start 携带。沿用 turn/start 的 'gpt-5'=server 默认哨兵约定 (省略),
          // 避免把占位 model id 发给 server。失败时 turn/start 透传仍是兜底。
          if (newModel && newModel !== 'gpt-5') await pushThreadSettings({ model: newModel });
        } catch (e) {
          // 抛回调用方前把三个快照恢复原值。host 的 applyRuntimeSetModelChange 在异常分支
          // 会把 session 的 provider route 恢复成旧值; 我们这边若留着新值, 下一 turn 就会
          // 走旧路由却按新 (provider, model) 解析窗口上限 —— 两边分叉正是收敛出错的根源。
          //
          // 当前**走不到这里**: 上面两个调用各自内部都已 catch(registerCodexReviewer…
          // 落 warn 后保留安全路由; pushThreadSettings 吞掉 RPC 失败, 靠 turn/start 透传
          // 兜底)。留这层是结构性防御 —— 以后有人往这段加会抛的步骤时, 快照不会悄悄与
          // 实际路由分叉。也因为当前不可达, 没有对应单测能触发它。
          mutableProviderId = prevProviderId;
          mutableModel = prevModel;
          mutableCatalogModel = prevCatalogModel;
          modelSwitchRecord = prevSwitchRecord;
          throw e;
        }
      },

      async setEffort(newEffort: Effort) {
        if (reviewMode) return;
        // 启动没传 effort 时 mutableEffort 被填成目录默认 high，但 hasSelectedEffort
        // 仍是 false。当轮显式选同一个 high 也是「未选 → 已选」，不能在这里返回：
        // 否则标记永远立不起来，当轮拉起的跨供应商子代理不会继承这个档位。
        const becameSelected = !hasSelectedEffort;
        if (newEffort === mutableEffort && !becameSelected) return; // 去重: 值没变且已选过，不重推
        const clamped = clampEffortForCodex(mutableModel, newEffort);
        log.debug('setEffort', { from: mutableEffort, to: newEffort, clamped });
        mutableEffort = newEffort;
        // 当轮显式改档（含改成「不用推理」的空字符串，以及首次选中与默认相同的 high）
        // 算已选，后面的重登才会把这个档位交给宿主。
        hasSelectedEffort = true;
        // thread 已启动 → 立即经 thread/settings/update 生效; 未启动由首个 turn/start
        // 携带 (TurnStartParams.effort, v2.rs:5800)。发 clamp 后的值, 与 turn/start 一致。
        if (clamped !== undefined) await pushThreadSettings({ effort: clamped });
        // 回执经常不带档位，对不齐 mutableEffort，上面的重登不会跑。当轮显式
        // 改档要在这里把新档位写进已经登记的智能路由，后面拉起的子代理才跟父任务一致。
        if (threadId && hostUsesCodexProxy) {
          registerCodexDeveloperInstructions(threadId, registeredDeveloperInstructions);
        }
      },

      getEffort() {
        return mutableEffort;
      },

      async setPermissionMode(newMode: PermissionMode) {
        if (hardReadOnly) {
          log.debug('setPermissionMode ignored for host-owned hard read-only session', {
            requested: newMode,
            reviewMode,
            readOnlyTools: opts.readOnlyTools === true,
          });
          return;
        }
        log.debug('setPermissionMode', { from: mutablePermissionMode, to: newMode });
        // 用户自己动过权限档 → 一次性提示重新武装(与 Claude 同口径)。
        // 档位变了 → 连**裁决缓存**一起清。缓存 key 不含 permissionMode,切离 Auto 再切回时
        // 会命中先前那条 `unavailable` block —— 审阅器早就恢复了,同一个动作还是被拒
        // (greptile P1 of #1574)。一次性提示同步重新武装:用户既然接管过,之后又不可用
        // 值得再提醒一次。
        if (newMode !== mutablePermissionMode) {
          autoReviewDecisionCache.clear();
          autoReviewUnavailableNotice.reset();
          autoReviewConfirmUndeliveredNotice.reset();
        }
        // Full access 才能批量放行挂起的 ask。切到 Auto 时，已有请求不能绕过
        // reviewer / 人工降级审批，先 fail-closed 关闭；后续重试按当前路由能力
        // 选择 auto_review 或 user reviewer。
        const allowPending = newMode === 'bypassPermissions';
        dismissAllPending(`permission_mode_changed_to_${newMode}`, allowPending ? 'allow' : 'deny', true);
        const wasAuto = mutablePermissionMode === 'auto';
        const wasBypass = mutablePermissionMode === 'bypassPermissions';
        const wasOpen = wasAuto || wasBypass;
        const tightensCurrentTurn =
          (newMode === 'ask' && wasOpen) ||
          (newMode === 'auto' && wasBypass);
        mutablePermissionMode = newMode;
        // 下一 turn 通过 approvalPolicy + 已激活的 profile / sandboxPolicy 透传。
        //
        // 收紧兜底 (auto/bypass → ask): 见 interruptTurnForPermissionTighten 顶注。
        // turn id 已知 → 立即中断; turn/start 在飞 (id 未回) → 置标记, 由
        // handleTurnStartResp / turnStarted 在拿到 id 的瞬间补中断。放宽则清标记
        // (收紧后又切回宽松档, 在飞的 turn 无需再中断)。
        // 过载重投持的是**冻结**策略。只看最近一次转换会漏掉 Full access → Ask →
        // Auto 这类中间态：Ask→Auto 不算收紧会把标记清掉，而冻结的 Full access 仍然
        // 比 Auto 宽，重投出来的 turn 就能以 Full access 执行（review #844 codex P1）。
        // 按严格度排序直接比冻结档与当前档。
        const retryPolicyLooserThanNow = overloadRetryPolicyLooserThan(newMode);
        if (!tightensCurrentTurn && !retryPolicyLooserThanNow) {
          pendingTightenInterrupt = false;
        } else if (!closed && (turnLaunchedUnattended || retryPolicyLooserThanNow)) {
          // 只中断 auto_review / never / Auto policy turn;普通 user reviewer 发射的
          // turn 审批请求照常流经本地、收紧即时生效,期间 UI 短暂切过宽松档
          // 不构成中断理由。
          // retryPolicyLooserThanNow 是过载重投的补充判据: 挂起的重投冻结的是发射时
          // 那档策略, 只看"最近一次转换算不算收紧"会漏掉 Full access → Ask → Auto
          // 这类中间态(review #844 codex P1)。
          if (currentTurnId !== null) {
            await interruptTurnForPermissionTighten(currentTurnId);
          } else if (isTurnStartPending || overloadRetry?.timer != null || overloadRetry?.inFlight === true) {
            // 过载退避等待中 / 重投 RPC 在途时，既没有 currentTurnId 也不一定有
            // isTurnStartPending，但重投持着的 turnParams 是**收紧之前**冻结的旧
            // 宽松策略。不置这个标记，重投出来的 turn 会在权限已被撤销后继续执行
            // 工具（review #844 codex P1）。与 turn/start 在飞的处理同构：标记由
            // handleTurnStartResp 在拿到 turn id 的瞬间消费并补中断。
            pendingTightenInterrupt = true;
          }
        }
      },

      async setExtraDirs(newDirs: string[], libraryRoot?: string | null) {
        if (hardReadOnly) return;
        // 低版本不得假授权:setExtraDirs 非空必须闸 app-server ≥0.144.6,抛错留给宿主记 not-granted。
        if (newDirs.length > 0 && !readonlyReferenceDirsSupported) {
          throw new Error(
            `Codex reference directories require app-server 0.144.6 or newer (current: ${initResp.userAgent ?? 'unknown'})`,
          );
        }
        mutableLibraryRoot = opts.remoteHostId ? undefined : (libraryRoot ?? (mutableLibraryRoot === undefined ? undefined : null));
        if (
          mutableExtraDirs.length === newDirs.length
          && mutableExtraDirs.every((dir, index) => dir === newDirs[index])
        ) return;
        mutableExtraDirs = [...newDirs];
        autoReviewDirectoryGeneration++;
        log.debug('setExtraDirs', { count: mutableExtraDirs.length });
      },

      async setWritableDirs(newDirs: string[]) {
        if (hardReadOnly) return;
        if (newDirs.length > 0 && !readonlyReferenceDirsSupported) {
          throw new Error(
            `Codex writable directories require app-server 0.144.6 or newer (current: ${initResp.userAgent ?? 'unknown'})`,
          );
        }
        if (
          mutableWritableDirs.length === newDirs.length &&
          mutableWritableDirs.every((dir, index) => dir === newDirs[index])
        ) return;
        // The active turn keeps the thread-local profile selected before
        // turn/start. Compare against that activated snapshot, not the mutable
        // list: a root added only for the next turn cannot require revocation.
        let revokesActiveProfileRoot = false;
        if (workspacePermissionProfileActive && workspacePermissionProfileFingerprint !== null) {
          try {
            const parsedFingerprint = JSON.parse(workspacePermissionProfileFingerprint) as {
              writableDirs?: unknown;
            };
            const activeRoots = parsedFingerprint.writableDirs;
            const nextRoots = new Set(newDirs);
            revokesActiveProfileRoot = !Array.isArray(activeRoots)
              || activeRoots.some((dir) => typeof dir !== 'string' || !nextRoots.has(dir));
          } catch {
            // Internal profile state that cannot be proven safe is tightened
            // fail-closed by stopping any turn that may still hold it.
            revokesActiveProfileRoot = true;
          }
        }
        mutableWritableDirs = [...newDirs];
        autoReviewDirectoryGeneration++;
        log.debug('setWritableDirs', { count: mutableWritableDirs.length });
        if (closed) return;
        if (currentTurnId !== null && revokesActiveProfileRoot) {
          await interruptTurnForPermissionTighten(currentTurnId);
          return;
        }
        if (
          isTurnStartPending
          || overloadRetry?.timer != null
          || overloadRetry?.inFlight === true
        ) {
          // Re-adding every root before the id arrives restores the old
          // profile's authority and cancels this root-specific interruption.
          pendingWritableRootRevocationInterrupt = revokesActiveProfileRoot;
        }
      },

      async setPlanMode(enabled: boolean) {
        if (reviewMode) return;
        if (mutablePlanMode === enabled) return;
        mutablePlanMode = enabled;
        log.debug('setPlanMode', { enabled });
        // 下一 turn 经 turn/start.collaborationMode 生效 (与 permissionMode 同款
        // "下一 turn 透传"语义); 中途关闭时挂起的 plan_review 由用户自行处理。
      },

      getPlanMode() {
        return mutablePlanMode;
      },

      getExecutionPlanMode() {
        return mutablePlanMode || planCycleActive || currentTurnPlanModeActive;
      },

      async setFastMode(enabled: boolean | 'ultrafast') {
        if (reviewMode && opts.fastModePolicy?.isAllowed() !== false) return;
        if (opts.fastModePolicy?.isAllowed() === false) enabled = false;
        // Compare exact tiers; undefined/null/default all mean standard.
        if (opts.fastModePolicy?.isAllowed() !== false && fastModeFromServiceTier(serviceTierState.value) === enabled) return;
        const next: ServiceTier | null = enabled === 'ultrafast' ? 'ultrafast' : enabled ? 'fast' : null;
        log.debug('setFastMode', { from: serviceTierState.value ?? null, to: next });
        serviceTierMutationGeneration += 1;
        serviceTierState.value = next;
        // thread 已启动 → 立即经 thread/settings/update 生效 (serviceTier 双 Option:
        // 'fast'=开 / null=清空 standard); 未启动则由首个 thread/start 携带。server 端
        // 若因模型不支持 fast 而降级, 会经 thread/settings/updated 通知回带, handlers
        // 里把 serviceTierState.value 对齐到权威值。失败时 turn/start 透传仍是兜底。
        await pushThreadSettings({ serviceTier: next }, opts.fastModePolicy?.isAllowed() === false);
      },

      async setVendorOptions(patch: Record<string, unknown>) {
        // Keep the same vendorOptions object so active MCP handlers and the
        // host bridge see runtime Orca role/workflow updates by reference.
        if (patch.orcaRole === 'lead' && vo.orcaRole !== 'lead') expectedMcpNeedsRecheck = true;
        Object.assign(vo, patch);
        registerRootCodexMcpContext();
        for (const descendantThreadId of descendantMcpThreadIds) {
          registerCodexMcpContext(descendantThreadId, 'descendant');
        }
        log.debug('setVendorOptions', {
          patchKeys: Object.keys(patch),
        });
      },

      getFastMode() {
        return fastModeFromServiceTier(serviceTierState.value);
      },

      async previewRewindFiles() {
        // Codex 的 thread/rollback 只裁剪对话上下文，不提供文件 checkpoint dry-run。
        // 代码回退由产品层 Git rollback 负责；单独点 Rewind 时 UI 会显示“无文件改动”。
        return {
          canRewind: true,
          filesChanged: [],
          insertions: 0,
          deletions: 0,
        };
      },

      async commitRewindFiles(_userUuid, _priorAssistantUuid, rewindOpts) {
        const tailTurnsToDrop = normalizeTailTurnsToDrop(rewindOpts?.tailTurnsToDrop);
        if (tailTurnsToDrop <= 0) {
          log.warn('commitRewindFiles called without tailTurnsToDrop; skipping thread/rollback', {
            threadId,
          });
          return { sdkSessionId: threadId };
        }
        const previousThreadId = threadId;
        let replacementThread: ThreadRollbackResponse['thread'] | undefined;
        // 运行时 ≥ 0.156.0 已移除 thread/rollback(#4994):不再白发一次注定 -32600 的
        // 请求,直接走原生边界 fork。版本未知/更老的 daemon 仍先试 rollback。
        let rollbackUnavailableReason: string | undefined = supportsCodexThreadRollback(initResp.userAgent)
          ? undefined
          : `thread/rollback removed in Codex app-server ${initResp.userAgent ?? 'unknown'} (0.156.0+)`;
        if (!rollbackUnavailableReason) {
          log.info('commitRewindFiles ▶ thread/rollback', {
            threadId,
            tailTurnsToDrop,
          });
          assertCurrentHost('thread/rollback');
          try {
            const rollbackResp = await host.request<ThreadRollbackResponse>(
              Method.ThreadRollback,
              { threadId, numTurns: tailTurnsToDrop } as ThreadRollbackParams,
            );
            replacementThread = rollbackResp.thread;
          } catch (error) {
            if (!isCodexRollbackUnavailableError(error)) throw error;
            rollbackUnavailableReason = isCodexRollbackMethodRemovedError(error)
              ? `thread/rollback rejected as unknown method by Codex app-server ${initResp.userAgent ?? 'unknown'}`
              : 'paginated thread rejects thread/rollback';
          }
        }
        if (!replacementThread) {
          // 分页线程(#4421)或运行时已移除该方法(#4994):app-server 不支持按 turn 数
          // 裁剪,改用与 forkSdkSession 相同的原生边界 fork —— 目标之前最后一个已完成
          // turn 作 lastTurnId,thread/fork 出一条截断后的新线程并把活动线程切过去。
          // native turn 计数含失败/重试轮次,与可见 user 消息数不一一对应,所以边界只认
          // 宿主传来的持久化锚点或按事件时间戳经 thread/turns/list 解析,绝不按 numTurns 数。
          //
          // daemon 以 unknown variant 拒绝 thread/rollback 本身就证明它 ≥ 0.156.0(该方法
          // 在此版本才被移除),原生 fork 与 thread/turns/list 必然可用;userAgent 缺失或
          // 无法解析时不能再拿版本串否决 fork(#5002 review P1)。
          const unavailableReason = rollbackUnavailableReason ?? 'thread/rollback unavailable';
          const rollbackMethodRemoved = unavailableReason.includes('unknown method')
            || unavailableReason.includes('removed in Codex');
          if (
            rewindOpts?.rewindsToNativeThreadStart === true
            && !normalizeNativeForkTurnId(rewindOpts.lastTurnId)
            && rewindOpts.forkAtTimestampMs === undefined
          ) {
            // 目标是当前原生线程的第一轮(宿主按消息时间线确认):前面没有 turn 可作
            // fork 边界,裁掉全部 turn 等价于一条空线程。按当前配置新开线程并切过去,
            // 旧线程与 fork 路径一样保留不动(#4994)。
            log.info('commitRewindFiles ▶ rewinding to native thread start; replacing with a fresh thread', {
              threadId,
              tailTurnsToDrop,
              reason: unavailableReason,
            });
            await replaceThreadWithCurrentProfile();
            currentTurnId = null;
            isTurnInFlight = false;
            log.info('commitRewindFiles ◀ fresh thread replaced rewound thread', {
              previousThreadId,
              threadId,
              tailTurnsToDrop,
            });
            return sdkSessionId ? { sdkSessionId } : {};
          }
          if (!rollbackMethodRemoved && !supportsCodexNativeTurnFork(initResp.userAgent)) {
            throw new Error(
              `Codex app-server ${initResp.userAgent ?? 'unknown'}: ${unavailableReason} and predates native turn fork (0.145.0); rewind is unavailable for this thread`,
            );
          }
          let lastTurnId = normalizeNativeForkTurnId(rewindOpts?.lastTurnId);
          if (!lastTurnId) {
            if (!rollbackMethodRemoved && !codexUserAgentAtLeast(initResp.userAgent, [0, 153, 4])) {
              throw new Error(
                `Codex app-server ${initResp.userAgent ?? 'unknown'}: ${unavailableReason} and cannot list native turns (0.153.4); rewind is unavailable for this thread`,
              );
            }
            lastTurnId = await resolveForkTurnAnchor(
              (method, params) => host.request<ThreadTurnsListResponse>(method, params as ThreadTurnsListParams),
              threadId,
              rewindOpts?.forkAtTimestampMs,
            );
          }
          log.info('commitRewindFiles ▶ thread/rollback unavailable; forking at native turn boundary', {
            threadId,
            tailTurnsToDrop,
            lastTurnId,
            reason: unavailableReason,
          });
          assertCurrentHost('thread/fork (rewind)');
          const forkParams: ThreadForkParams = {
            threadId,
            lastTurnId,
            ...(rollbackMethodRemoved || supportsCodexForkExcludeTurns(initResp.userAgent) ? { excludeTurns: true } : {}),
            ...(opts.workingDir ? { cwd: opts.workingDir } : {}),
            // Native fork reloads the host defaults rather than inheriting the
            // source thread's overrides. Reapply the task's execution environment,
            // MCP routes and capability isolation before the new runtime starts.
            ...currentThreadWorkspaceConfig(),
            ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
            ...(mutableModel && mutableModel !== 'gpt-5' ? { model: mutableModel } : {}),
            ...(serviceTierState.value !== undefined ? { serviceTier: serviceTierState.value } : {}),
            ...(developerInstructions && !useProxyChannel ? { developerInstructions } : {}),
          };
          const forkResp = await withMcpDiscoveryContext(() => host.request<ThreadForkResponse>(
            Method.ThreadFork, forkParams, criticalThreadRpcOptions(),
          ));
          replacementThread = forkResp.thread;
        }
        const nextThreadId = replacementThread.id || previousThreadId;
        await recordNativeThreadLocation(replacementThread);
        if (nextThreadId !== previousThreadId) {
          const released = await releaseCurrentThreadSubscription('thread/rollback subscription release');
          if (!released) {
            throw staleHostError('thread/rollback subscription cleanup');
          }
          unregisterCodexMcpContext(previousThreadId);
          if (closed) {
            await unsubscribeDetachedThread(
              nextThreadId,
              'thread/rollback replacement cleanup after close',
            );
            log.info('commitRewindFiles discarded replacement after concurrent close', {
              previousThreadId,
              nextThreadId,
            });
            return sdkSessionId ? { sdkSessionId } : {};
          }
          threadId = nextThreadId;
          sdkSessionId = nextThreadId;
          workspacePermissionProfileActive = false;
          workspacePermissionProfileFingerprint = null;
          threadMayHaveRollout = true;
          subscription = host.subscribeThread(threadId, handlers, threadOwner);
          registerRootCodexMcpContext();
          refreshCodexAutoReviewerRoute(threadId);
          registerCodexDeveloperInstructions(threadId, registeredDeveloperInstructions);
          eventQueue.push({ type: 'session_id', data: sdkSessionId, source: 'codex' });
          await reportExpectedRuntimeMcpAvailability();
        } else {
          sdkSessionId = threadId;
          threadMayHaveRollout = true;
        }
        currentTurnId = null;
        isTurnInFlight = false;
        log.info('commitRewindFiles ◀ thread/rollback done', {
          threadId,
          tailTurnsToDrop,
        });
        return sdkSessionId ? { sdkSessionId } : {};
      },

      compactSession(instructions?: string): Promise<ManualCompactResult> {
        if (closed) return Promise.reject(new Error('Codex session is closed'));
        if (instructions?.trim()) {
          return Promise.reject(Object.assign(new Error('Codex native compaction does not support custom instructions'),
            { code: 'UNSUPPORTED_CAPABILITY' }));
        }
        if (handle.isTurnRunning?.() || isTurnStartPending || inFlightStarts.size > 0) {
          return Promise.reject(new Error('Cannot compact while a Codex turn is active'));
        }
        if (turnStartFailedWithoutTurnId) {
          return Promise.reject(new Error('Codex has an unconfirmed previous turn; resume the task before compacting'));
        }
        assertCurrentHost('thread/compact/start');
        resubscribeAfterTransportErrorIfNeeded();
        discardOverloadRetry('manual compact');
        compactionStormTracker.reset();
        usageTracker.beginTurn();
        settledTurnSegmentIds.clear();
        const result = new Promise<ManualCompactResult>((resolve, reject) => {
          manualCompact = {
            turnId: null, boundarySeen: false, cancelled: false, resolve, reject,
            tokensBefore: usageTracker.snapshot().contextTokens ?? 0,
            timer: setTimeout(() => {
              // No confirmed terminal: retire this handle before accepting another send.
              retireManualCompact(new Error('Codex compaction timed out'));
            }, 10 * 60_000),
          };
        });
        const operation = manualCompact;
        eventQueue.push({
          type: 'status',
          data: { status: 'Compacting context…', ...usageTracker.snapshot(), isRunning: true, manualCompact: true },
          source: 'codex',
        });
        void host.request(Method.ThreadCompactStart, { threadId }).catch((error: unknown) => {
          if (manualCompact !== operation) return; // A native terminal may precede the ACK.
          // Admission may have timed out after the server accepted it. Unsubscribe
          // rather than letting a late compact turn become the next user's turn.
          retireManualCompact(error instanceof Error ? error : new Error(String(error)));
        });
        return result;
      },

      hasPendingHostOperation() {
        return manualCompact !== null;
      },

      async hasLiveBackgroundWork() {
        if (closed) return false;
        // Native children keep running after the parent turn completes; closing
        // would unsubscribe their parent thread and interrupt them.
        if (subagentLiveCards.hasRunning) return true;
        if (yieldedExecCellsByTurnId.size > 0 || interactionContinuation !== null) return true;
        for (const claim of yieldContinuationClaims.values()) if (!claim.settled || claim.pendingBoundaryEvents > 0) return true;
        for (const claim of interactionContinuationClaims.values()) if (!claim.settled || claim.pendingBoundaryEvents > 0) return true;
        if (overloadRetryPending()) return true;
        // Unified exec processes (dev servers, watchers) can be left running on
        // purpose and die with the thread runtime. Unknown counts as busy.
        if (skipIfStaleHost('thread/backgroundTerminals/list')) return true;
        const listed = await host.request<ThreadBackgroundTerminalsListResponse>(
          Method.ThreadBackgroundTerminalsList,
          { threadId, limit: 1 },
          { timeoutMs: BACKGROUND_TERMINALS_PROBE_TIMEOUT_MS },
        );
        return !Array.isArray(listed?.data) || listed.data.length > 0;
      },

      isTurnRunning() {
        // 本方法是 Session.send() 的 in-flight guard 判据（另见上方 turn/start
        // 失败收口处的注释）。过载重投把这一轮拆成了两段 app-server 侧「没有活着
        // 的 turn」但逻辑上没结束的窗口，只看 isTurnInFlight 都会漏：并发 send
        // 被误接受后，send() 开头的 cancelOverloadRetry 会把原消息静默丢掉。
        //
        // 三种状态见 overloadRetryPending 的注释(退避等待 / RPC 在途 / 失败已延后
        // 等补排)。漏掉"已延后"那种时, Session.send() 会把会话当 idle 接受第二条
        // 消息, 把第一条的重投状态连同它仍在飞的原始 RPC 一起丢掉
        // (review #844 codex P1)。三者都在 retry() 的 finally /
        // rescheduleDeferredCapacityFailure / cancelOverloadRetry 里必定复位。
        // **不把 `isTurnStartPending` 一起算进来**：正常 send 路径上它必须保持
        // idle 语义——终态先于 turn/start 响应到达时（协议允许的乱序），
        // coordinator 要看到 idle 才能收口，否则 send 挂死（既有用例
        // "accepts terminal error before TurnStartResponse…" 锁的就是这条）。
        //
        // yield continuation claim 把 provider turn/completed 与产品结束拆开:
        // 等 cell / 续段尚未启动时 isTurnInFlight 已是 false, 但仍是同一产品请求。
        return manualCompact !== null || isTurnInFlight
          || overloadRetryPending()
          || yieldContinuationInFlight
          || activeYieldContinuationClaim() != null
          || interactionContinuation != null;
      },

      beginTurnContinuationWait(continuationId?: number) {
        if (continuationId === undefined) return null;
        return yieldContinuationClaims.get(continuationId)?.state
          ?? interactionContinuationClaims.get(continuationId)?.state ?? null;
      },

      onTurnContinuationChange(listener) {
        yieldContinuationListeners.add(listener);
        return () => yieldContinuationListeners.delete(listener);
      },
    };

    if (opts.resumeSessionId && threadMayHaveRollout) {
      const schedulerRefresh = ensureSchedulerMcpForResumedThread();
      if (schedulerRefresh) await schedulerRefresh;
    }
    await reportExpectedRuntimeMcpAvailability();
    return handle;
  }

  /**
   * Phase 3: thread/fork — Codex 协议层 fork 当前 thread 成新 thread。
   *
   * 与 Claude 不同:
   *  - Claude fork 可 truncate 到指定 message uuid (sdkForkSession upToMessageId)
   *  - Codex 新消息保存原生 turn id,直接用 lastTurnId 精确 fork
   *  - 老消息没有原生锚点时,分页 daemon 查 turn 元数据；旧 daemon 才用 rollback
   *
   * opts.upToMessageId 在 Codex 这里被忽略。uuidMap 返回空 — Codex 不使用
   * Claude message uuid；原生 turn 锚点由 usedNativeForkAnchor 单独声明可复用。
   */
  private hasLocalCodexHome(): boolean {
    return Boolean(this.codexHome) && !isRemoteLikePath(this.codexHome ?? '');
  }

  private async findRolloutPath(threadId: string, preferredPath?: string, homeOverride?: string): Promise<string> {
    if (preferredPath && !isRemoteLikePath(preferredPath)) {
      const preferredName = path.basename(preferredPath);
      if (preferredName.startsWith('rollout-') && preferredName.endsWith(`${threadId}.jsonl`)) {
        try {
          const stat = await fs.stat(preferredPath);
          if (stat.isFile()) return preferredPath;
        } catch {
          // Fall through to the normal CODEX_HOME scan when preparation only
          // returned a stale state-db pointer.
        }
      }
    }
    const codexHome = homeOverride ?? this.codexHome;
    if (!codexHome || isRemoteLikePath(codexHome)) {
      throw new Error('Codex rollout path is unavailable for this session');
    }

    const roots = [
      path.join(codexHome, 'sessions'),
      path.join(codexHome, 'archived_sessions'),
    ];
    let bestPath = '';
    let bestMtimeMs = -1;

    const visit = async (dir: string): Promise<void> => {
      let entries: Array<import('node:fs').Dirent>;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await visit(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!entry.name.startsWith('rollout-') || !entry.name.endsWith(`${threadId}.jsonl`)) continue;
        const stat = await fs.stat(full);
        if (stat.mtimeMs > bestMtimeMs) {
          bestPath = full;
          bestMtimeMs = stat.mtimeMs;
        }
      }
    };

    for (const root of roots) {
      await visit(root);
    }
    if (!bestPath) {
      throw new Error(`Codex rollout not found for thread ${threadId}`);
    }
    return bestPath;
  }

  async requiresCodexThreadHostTransfer(
    opts: Parameters<BaseAgent['requiresCodexThreadHostTransfer']>[0],
  ): Promise<boolean> {
    if (opts.remoteHostId) return false;
    const observedHosts = new Set<AppServerHost>();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const hosts = new Map([...this.hosts].filter(([key]) => key.startsWith('local')));
      const generations = new Map([...this.hostGenerations].filter(([key]) => key.startsWith('local')));
      const writerCandidates = new Map([...hosts.values()].map((host) => [host, host.writerCandidate]));
      const threadSubscribed = new Map([...hosts.values()].map((host) => [host, host.hasThreadSubscription(opts.threadId)]));
      for (const host of hosts.values()) observedHosts.add(host);
      const registryCurrent = () => {
        const currentHosts = [...this.hosts].filter(([key]) => key.startsWith('local'));
        const currentGenerations = [...this.hostGenerations].filter(([key]) => key.startsWith('local'));
        return currentHosts.length === hosts.size && currentGenerations.length === generations.size
          && currentHosts.every(([key, host]) => hosts.get(key) === host
            && writerCandidates.get(host) === host.writerCandidate
            && threadSubscribed.get(host) === host.hasThreadSubscription(opts.threadId))
          && currentGenerations.every(([key, generation]) => generations.get(key) === generation);
      };
      const settleRetirements = async () => {
        for (const [key, entry] of this.retiringHosts) {
          if (key.startsWith('local')) observedHosts.add(entry.host);
        }
        // Do not retry a failed retirement here: callers must not commit a new
        // route after a failed exit proof, even if the registry later changes.
        await awaitCodexRouteSelection(Promise.all([...observedHosts].map((host) =>
          this.hostRetirementResults.get(host))), this.routeResolutionAbort.signal);
      };
      await settleRetirements();
      if (!registryCurrent()) continue;
      const selection = await this.resolveLocalAuthSelection(opts.providerId, opts.model);
      const contextWindow = opts.reviewMode ? null
        : await this.deps.resolveCodexThreadContextWindow?.(opts.providerId, opts.model);
      const accountProviderId = this.deps.isCodexAccountProvider?.(opts.providerId) ? opts.providerId! : undefined;
      const storage = await this.deps.resolveCodexThreadStorage?.(opts.threadId);
      const companionEnvironment = opts.sessionId
        ? await this.deps.resolveSessionEnvironment?.(opts.sessionId) : undefined;
      // Same identity as the live session's host (startSession), including the subscription account
      // it runs on; without it a session's own host looked like another writer and every explicit
      // route apply closed and relinked an unchanged session.
      const subscriptionAccount = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
      const baseIdentity = {
        sessionId: opts.sessionId ?? '', accountProviderId,
        accountSessionHost: subscriptionAccount !== undefined || accountProviderId !== undefined
          || this.deps.isolateCodexAccountSessions === true,
        reviewMode: opts.reviewMode === true,
        customContext: typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0,
        policy: selection.policy, environmentIdentity: companionEnvironment?.identity,
      };
      const subscriptionSuffix = subscriptionAccount ? `:subscription:${subscriptionAccount.id}` : '';
      const targetKey = localSessionHostIdentity({ ...baseIdentity, storage }) + subscriptionSuffix;
      const freshLiveKey = storage ? localSessionHostIdentity(baseIdentity) + subscriptionSuffix : targetKey;
      if (!selection.isCurrent()) throw new CodexRouteSelectionChangedError();
      for (const [key, host] of hosts) {
        if (!registryCurrent()) break;
        if (key === targetKey || !host.writerCandidate) continue;
        // A session created via thread/start (without resumeSessionId) runs on the un-suffixed
        // host key, then indexes its rollout location. While that same host still holds the live
        // subscription for opts.threadId, an unchanged route stays on this host instead of closing
        // and relinking it; once unsubscribed/closed, the next resume opens targetKey (with
        // `:storage:...`), so a retained writer still requires transfer.
        if (key === freshLiveKey && threadSubscribed.get(host)) continue;
        let cursor: string | null = null;
        do {
          const result: { data: string[]; nextCursor?: string | null } | null = await awaitCodexRouteSelection(
            host.request<{ data: string[]; nextCursor?: string | null }>('thread/loaded/list', { cursor }, { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS }),
            this.routeResolutionAbort.signal,
          ).catch((error) => { if (!registryCurrent()) return null; throw error; });
          if (!selection.isCurrent()) throw new CodexRouteSelectionChangedError();
          if (!result || !registryCurrent()) break;
          // A closed business handle does not release the native 0.153 writer.
          if (result.data?.includes(opts.threadId)) return true;
          cursor = result.nextCursor ?? null;
        } while (cursor !== null);
      }
      await settleRetirements();
      if (!registryCurrent()) continue;
      if (!selection.isCurrent()) throw new CodexRouteSelectionChangedError();
      return false;
    }
    throw new CodexRouteSelectionChangedError('Codex writer registry did not stabilize', false);
  }

  async forkSdkSession(opts: ForkSdkSessionOptions): Promise<ForkSdkSessionResult> {
    const nativeSubscriptionAccount = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
    nativeSubscriptionAccount?.assertCurrent();
    const log = this.deps.logger.child('codex/fork');
    const tailTurnsToDrop = normalizeTailTurnsToDrop(opts.tailTurnsToDrop);
    let lastTurnId = normalizeNativeForkTurnId(opts.lastTurnId);
    const forkAccountId = this.deps.isCodexAccountProvider?.(opts.providerId) ? opts.providerId! : undefined;
    const forkCredentialMode = forkAccountId ? 'oauth-bearer' : resolveAgentCredentialMode({
      agentKind: 'codex',
      providerId: opts.providerId,
      model: opts.model,
    });

    // Codex 0.153 keeps unsubscribed threads loaded for 30 minutes. Even an
    // exact native-turn fork must own a one-shot host: returning its child ID
    // before that process exits leaves a writer that blocks a different host
    // from resuming the child. Never retire the shared host to release it.
    // 故障半径隔离(2026-08-08 实排):thread/fork 的响应体与源 thread 历史成正比、
    // 无上界 —— 47MB rollout 实测产出 31MiB 单行 NDJSON,超过 client 16MiB
    // maxLineBytes 守卫后整条连接被熔断,当时共享 utility host 上挂着的 5 个活跃
    // session 全部同时报错。fork 是离线控制面操作(不跑 turn、无订阅者),改用
    // 唯一 key 的一次性 app-server:超限只让 fork 自己失败,不波及活跃任务。
    const forkRouteSignal = this.routeResolutionAbort.signal;
    const forkBaseHostKey = forkAccountId ? `local-account:${forkAccountId}:${localForkHostKey()}` : localForkHostKey();
    let forkHostKey = forkBaseHostKey;
    let releaseForkLease: (() => void) | undefined;
    let forkHost: AppServerHost | undefined;
    let forkHostRetired = false;
    let stage: CodexForkStage = 'source-prepare';
    let operationFailed = false;
    let forkFailure: CodexForkError | undefined;
    const createdThreadIds = new Set<string>();
    const cleanupCreatedThreads = async (): Promise<void> => {
      if (!forkHost || createdThreadIds.size === 0) return;
      for (const threadId of createdThreadIds) {
        try {
          // Request graceful cleanup before retiring the one-shot host.
          // Since 0.153 this only schedules unload, so the process shutdown
          // below is the barrier that releases the writer and allows the new
          // session to resume with its own MCP instance configuration.
          await forkHost.unsubscribeThread(threadId);
        } catch (error) {
          log.warn('fork child cleanup failed; ephemeral fork host will be retired', {
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }
      createdThreadIds.clear();
    };
    const retireForkHost = async (throwOnShutdownFailure: boolean): Promise<void> => {
      if (!forkHost || forkHostRetired) return;
      // retireHostKey removes the unique host from the registry before closing
      // its transport. Even when close reports an error, a second registry
      // lookup cannot make that same process safer to reuse.
      forkHostRetired = true;
      await this.retireHostKey(forkHostKey, 'Codex fork host is single-use', {
        failIfActive: false,
        logPrefix: 'codex fork host cleanup',
        expectedHost: forkHost,
        throwOnShutdownFailure,
      });
    };
    log.info('forkSdkSession ▶', {
      sourceSdkSessionId: opts.sourceSdkSessionId,
      upToMessageId: opts.upToMessageId,
      lastTurnId,
      tailTurnsToDrop,
      stripEncryptedReasoning: opts.stripEncryptedReasoning === true,
      forkHostKey,
      note: 'Codex 精确 fork: 独立一次性 host 上 thread/fork 后按需 thread/rollback 新 thread 尾部 turn',
    });
    try {
      const guestCodexHome = opts.hostedGuestHome ? path.join(opts.hostedGuestHome, 'codex') : undefined;
      // 受邀者的 fork 只能走分享的供应商：没有供应商时不退回成普通 host(那会用上本机用户的登录)。
      if (guestCodexHome && !opts.providerId) throw new Error('shared-provider Codex fork requires the shared provider');
      const forkStorage = guestCodexHome
        ? { historyHome: guestCodexHome, sqliteHome: guestCodexHome }
        : await this.deps.resolveCodexThreadStorage?.(opts.sourceSdkSessionId);
      // Fork requires actual history; it must never use resume's unused-thread recovery.
      if (forkStorage?.rolloutPath && !(await fs.lstat(forkStorage.rolloutPath)).isFile()) {
        throw new CodexResumePreparationBlockedError('Codex fork history is unavailable');
      }
      // Source history inspection must not depend on the credentials we are leaving.
      let preparedSourcePath = opts.stripEncryptedReasoning && !guestCodexHome
        ? nativeSubscriptionAccount
          ? await this.deps.prepareCodexResumeSession?.(opts.sourceSdkSessionId, { codexHome: nativeSubscriptionAccount.configDir })
          : await this.deps.prepareCodexResumeSession?.(opts.sourceSdkSessionId)
        : undefined;
      let historyChecked = false;
      if (opts.stripEncryptedReasoning && (preparedSourcePath || this.codexHome)) {
        await assertCodexRolloutRewriteSupported(preparedSourcePath || await this.findRolloutPath(opts.sourceSdkSessionId, undefined, nativeSubscriptionAccount?.configDir));
        historyChecked = true;
      }
      const forkSqliteHome = forkStorage?.sqliteHome;
      let forkCodexHome: string | undefined;
      let forkDispatched = false;
      const { host, resp, initResp, usedNativeForkAnchor } = await (async () => {
        for (let attempt = 0; ; attempt++) {
          forkRouteSignal.throwIfAborted();
          const selection = await this.resolveLocalAuthSelection(opts.providerId, opts.model ?? '');
          forkHostKey = codexLocalAuthHostIdentity(forkBaseHostKey, selection.policy);
          forkHostRetired = false;
          stage = 'host-create';
          try {
            const leased = await this.acquireHostOperation(async () => {
            const host = await this.getHost(undefined, forkCredentialMode, {
              nativeSubscriptionAccount,
              keyOverride: forkHostKey,
              ...(forkAccountId ? { providerId: forkAccountId } : {}),
              ...(forkSqliteHome ? { sqliteHome: forkSqliteHome } : {}),
              ...(forkStorage ? { historyHome: forkStorage.historyHome } : {}),
              // 受邀者的 fork 同样要有独占的、按会话收窄的 proxy。fork 只做 thread/fork 与 rollback、
              // 不跑 turn：会话 id 用这次 fork 独有、不登记的 key，受邀者守门因此拒绝它经分享供应商发出的
              // 任何请求，不会借到源任务或其他受邀者的授权。
              ...(guestCodexHome && opts.providerId ? {
                deviceHostedGuestProviderId: opts.providerId,
                deviceHostedGuestSessionId: forkBaseHostKey,
                deviceHostedGuestModelIds: opts.model ? [opts.model] : [],
                nativeStorageOnly: true,
              } : {}),
              routeIsCurrent: selection.isCurrent,
              routeSignal: forkRouteSignal,
              ...(selection.policy === 'isolated' ? { localAuthPolicy: selection.policy } : {}),
              hostPurpose: 'control-plane',
            });
            return { key: forkHostKey, host };
            });
            const { host } = leased;
            releaseForkLease = leased.release;
            forkHost = host;
            stage = 'host-start';
            const customProvider = guestCodexHome || forkAccountId || nativeSubscriptionAccount || opts.remoteHostId
              ? null : host.getCustomProviderModelProviderId?.(opts.providerId, opts.model);
            if (customProvider) await host.selectModelProvider(customProvider);
            const initResp = await host.ensureStarted();
            // Child rollout discovery scans this.codexHome. The fork host may be
            // the first host started by this process, so hydrate it here.
            forkCodexHome = initResp.codexHome ?? undefined;
            if (forkCodexHome && !forkAccountId && !nativeSubscriptionAccount && !forkStorage) this.codexHome = forkCodexHome;
            // Imported Codex threads may still live under another CODEX_HOME. Resume
            // already asks the desktop host to link/adopt their state and rollout;
            // fork must cross the same preparation boundary before thread/fork or the
            // fork app-server cannot resolve a freshly imported thread.
            // A first host may have just created the managed state DB needed for imports.
            stage = 'source-prepare';
            if (!guestCodexHome) preparedSourcePath ??= nativeSubscriptionAccount
              ? await this.deps.prepareCodexResumeSession?.(opts.sourceSdkSessionId, { codexHome: forkCodexHome ?? nativeSubscriptionAccount.configDir })
              : await this.deps.prepareCodexResumeSession?.(opts.sourceSdkSessionId);
            if (opts.stripEncryptedReasoning && !historyChecked) {
              // Check before allocating a child: indexed native history must go through
              // Cindy's handoff recovery, never a file rewrite that invalidates Codex's DB.
              await assertCodexRolloutRewriteSupported(preparedSourcePath || await this.findRolloutPath(opts.sourceSdkSessionId, undefined, forkCodexHome ?? nativeSubscriptionAccount?.configDir));
            }
            if (
              !lastTurnId && (tailTurnsToDrop > 0 || opts.forkAtTimestampMs !== undefined) && !opts.stripEncryptedReasoning
              && codexUserAgentAtLeast(initResp.userAgent, [0, 153, 4])
            ) {
              // Older/failed messages have no persisted UI anchor. Paginated threads
              // reject rollback, so resolve the requested boundary with metadata only
              // before allocating a child. Never rewrite indexed rollout files.
              lastTurnId = await resolveForkTurnAnchor(
                (method, params) => host.request(method, params),
                opts.sourceSdkSessionId,
                opts.forkAtTimestampMs,
              );
            }
            forkRouteSignal.throwIfAborted();
            if (!selection.isCurrent()) throw new CodexRouteSelectionChangedError();
            const usedNativeForkAnchor = Boolean(
              lastTurnId && !opts.stripEncryptedReasoning && supportsCodexNativeTurnFork(initResp.userAgent),
            );
            let guestForkConfig: Record<string, unknown> | undefined;
            if (guestCodexHome) {
              // Fork starts a native runtime even without a turn. It must not
              // initialize the provider's MCP or connectors while copying history;
              // the child receives its consumer routes when startSession resumes it.
              await assertNoCodexUserInstructions(forkCodexHome);
              const features = await listCodexFeatures(cursor => host.request(
                Method.ExperimentalFeatureList, { cursor, limit: 100 },
                { timeoutMs: CRITICAL_THREAD_RPC_TIMEOUT_MS },
              ));
              guestForkConfig = {
                ...await this.buildLocalCapabilityIsolationConfig(host, opts.workingDir ?? guestCodexHome),
                ...CODEX_DEVICE_HOSTED_GUEST_THREAD_CONFIG,
                ...codexGuestFeatureOverrides(features),
              };
            }
            const params: ThreadForkParams = {
              threadId: opts.sourceSdkSessionId,
              ...(customProvider ? { modelProvider: customProvider } : {}),
              ...(preparedSourcePath ? { path: preparedSourcePath } : {}),
              ...(!usedNativeForkAnchor ? { persistExtendedHistory: true } : {}),
              ...(usedNativeForkAnchor ? { lastTurnId } : {}),
              // 响应体瘦身:fork 后 Cindy 自己的会话数据负责历史展示,thread.turns 全量
              // 回传只会撑爆单行上限。老 daemon 不认识该字段则保持 legacy 行为 —— 此时
              // 一次性 host 的隔离仍兜住故障半径。
              ...(supportsCodexForkExcludeTurns(initResp.userAgent) ? { excludeTurns: true } : {}),
              ...(opts.workingDir ? { cwd: opts.workingDir } : {}),
              ...(guestForkConfig ? { config: guestForkConfig } : {}),
            };
            // Once dispatched, a lost response may still mean a child was allocated.
            stage = 'thread-fork';
            const resp = await host.request<ThreadForkResponse>(Method.ThreadFork, params, {
              beforeDispatch: () => {
                forkRouteSignal.throwIfAborted();
                if (!selection.isCurrent()) throw new CodexRouteSelectionChangedError();
                forkDispatched = true;
              },
            });
            return { host, resp, initResp, usedNativeForkAnchor };
          } catch (error) {
            if (!forkDispatched && error instanceof CodexRouteSelectionChangedError && !forkRouteSignal.aborted) {
              await retireForkHost(true);
              releaseForkLease?.();
              releaseForkLease = undefined;
              forkHost = undefined;
              if (attempt < 7) continue;
            }
            if (opts.stripEncryptedReasoning && error instanceof AgentNotAuthenticatedError) {
              throw new CodexHistoryRecoveryRequiredError();
            }
            throw error;
          }
        }
      })();
      let newSdkSessionId = resp.thread.id;
      if (forkCodexHome && typeof resp.thread.path === 'string') {
        await this.deps.recordCodexThreadLocation?.(newSdkSessionId, forkSqliteHome ?? forkCodexHome, resp.thread.path);
      }
      createdThreadIds.add(newSdkSessionId);
      if (!usedNativeForkAnchor && tailTurnsToDrop > 0) {
        const rollbackParams: ThreadRollbackParams = {
          threadId: newSdkSessionId,
          numTurns: tailTurnsToDrop,
        };
        // thread/rollback 没有 excludeTurns 对应物,响应仍可能携带完整历史;
        // 超限时熔断的只是这台一次性 host,活跃 session 不受影响。
        stage = 'thread-rollback';
        if (!supportsCodexThreadRollback(initResp.userAgent)) {
          // 0.156.0+ 已移除 thread/rollback(#4994)。走到这里只剩没有原生锚点的
          // 尾裁(例如剥离加密 reasoning 的跨供应商 fork),daemon 会以 -32600
          // unknown variant 拒绝;直接给出可定位的错误,子线程仍由 finally 清理。
          throw new Error(
            `Codex app-server ${initResp.userAgent ?? 'unknown'} removed thread/rollback (0.156.0+); cannot trim ${tailTurnsToDrop} tail turn(s) without a native turn anchor`,
          );
        }
        const rollbackResp = await host.request<ThreadRollbackResponse>(
          Method.ThreadRollback,
          rollbackParams,
        );
        const rollbackThreadId = rollbackResp.thread.id || newSdkSessionId;
        createdThreadIds.add(rollbackThreadId);
        newSdkSessionId = rollbackThreadId;
        if (forkCodexHome && typeof rollbackResp.thread.path === 'string') {
          await this.deps.recordCodexThreadLocation?.(newSdkSessionId, forkSqliteHome ?? forkCodexHome, rollbackResp.thread.path);
        }
      }
      if (opts.stripEncryptedReasoning) {
        // Legacy unindexed history can be sanitized after the one-shot writer closes.
        // Indexed history was rejected before fork; a second guard inside the sanitizer
        // also protects against a newer child format returned by the native daemon.
        stage = 'child-cleanup';
        await cleanupCreatedThreads();
        stage = 'host-retire';
        await retireForkHost(true);
        stage = 'child-sanitize';
        const childRolloutPath = await this.findRolloutPath(newSdkSessionId, undefined, forkCodexHome);
        const sanitizeStats = await sanitizeCodexForkRolloutFileInPlace(childRolloutPath);
        log.info('fork child rollout sanitized', {
          newSdkSessionId,
          unsafeLines: sanitizeStats.unsafeLines,
          rewrittenLines: sanitizeStats.rewrittenLines,
          strippedBytes: sanitizeStats.strippedBytes,
        });
      }
      log.info('forkSdkSession ◀', { newSdkSessionId, tailTurnsToDrop });
      return {
        newSdkSessionId,
        uuidMap: new Map(),
        ...(usedNativeForkAnchor ? { usedNativeForkAnchor: true } : {}),
      };
    } catch (error) {
      operationFailed = true;
      // Recovery and authentication are control signals consumed by callers.
      if (
        isCodexHistoryRecoveryRequired(error) ||
        error instanceof AgentNotAuthenticatedError ||
        error instanceof CodexResumePreparationBlockedError ||
        (error instanceof Error && error.name === 'AbortError')
      ) throw error;
      forkFailure = new CodexForkError(stage, error);
      throw forkFailure;
    } finally {
      try {
        await cleanupCreatedThreads();
      } catch (error) {
        // A cleanup failure must never replace the primary failure.
        if (!operationFailed) {
          operationFailed = true;
          forkFailure = new CodexForkError('child-cleanup', error);
          throw forkFailure;
        }
        if (forkFailure) forkFailure.cleanupFailed = true;
      } finally {
        // 一次性 host 用完即收,无论成败。key 唯一、无 session 绑定,
        // retire 不会波及任何共享 host 或活跃会话。
        try {
          if (forkHost && !forkHostRetired) {
            // Unsubscribe is not a writer-release barrier. Never publish a
            // successful fork unless physical shutdown has been confirmed.
            await retireForkHost(true).catch((err) => {
              if (!operationFailed) throw new CodexForkError('host-retire', err);
              if (forkFailure) forkFailure.cleanupFailed = true;
              log.warn('fork host retire failed', {
                forkHostKey,
                err: err instanceof Error ? err.message : String(err),
              });
            });
          }
        } finally {
          releaseForkLease?.();
        }
      }
    }
  }

  /**
   * app.before-quit 调一次, 杀所有 codex app-server 子进程 (本地 spawn + 远端
   * SSH-bridged 各一份)。Windows 不会随父进程死, 必须显式收割。幂等。
   */
  async dispose(): Promise<void> {
    this.routeResolutionAbort.abort(new Error('Codex route selection cancelled by dispose'));
    this.routeResolutionAbort = new AbortController();
    // Drain any in-flight memory preparation (git scope probes aborted above
    // and already-started loadMemoryContext() calls) so neither Windows
    // worktree teardown nor MakerMemoryManager.dispose() races with them.
    const memoryPrepSettlement = Promise.allSettled(Array.from(this.inFlightMemoryPreps));
    const skillDiscoveryRetirement = Promise.allSettled(Array.from(this.skillDiscoveryHosts, async (host) => {
      await host.retire('CodexAgent.dispose()', { throwOnTransportError: true });
      this.skillDiscoveryHosts.delete(host);
    }));
    this.deps.logger.error('codex dispose called', {
      hostCount: this.hosts.size,
      inflightCount: this.hostPromises.size,
      createHostSeqByKey: Object.fromEntries(this.createHostSeqByKey),
    });
    // 如果有正在创建中的 host (logout 撞上启动期 in-flight getHost), 等它出来再 shutdown,
    // 否则刚 spawn 出来的子进程没人收 → 孤儿。await 失败说明创建本身炸了, 没东西可收。
    //
    // **before-quit 兜底**: hostPromise 卡住 (auth.getState hang / prepareCodexExtraSpawnConfig
    // hang) 时不能让 dispose 跟着卡到 lifecycle 6s 超时, 否则 SIGTERM 永远发不出。安全性:
    // hostPromise resolve 之前真正的 child spawn 还没发生 (start() 在 ensureStarted
    // 里才调, app-server/host.ts), 所以超时跳过 host.shutdown 不会留孤儿子进程。
    if (this.hostPromises.size > 0) {
      const inflightSnapshot = Array.from(this.hostPromises.values()).map((entry) => entry.promise);
      for (const key of this.hostPromises.keys()) {
        this.bumpHostGeneration(key);
      }
      try {
        await Promise.race([
          Promise.allSettled(inflightSnapshot),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('hostPromise timeout in dispose (1500ms)')), 1500),
          ),
        ]);
      } catch (e) {
        this.deps.logger.warn('codex dispose: hostPromise await skipped', {
          message: (e as Error).message,
        });
      }
    }
    // `dispose()` is normally used during app shutdown, but auth/config
    // boundaries can reach it while a turn is still attached.  Retiring a
    // host silently clears its subscribers; without the same structured
    // notification used by `retireHostKey(..., failIfActive: false)`, an
    // in-flight Computer Use turn remains busy forever after its transport
    // disappears. Notify hosts before retirement so the
    // session can emit its terminal interruption and release its input/turn
    // ownership.
    const hostsToRetire = new Map<string, AppServerHost>();
    for (const [key, host] of this.hosts) hostsToRetire.set(key, host);
    for (const [key, entry] of this.retiringHosts) {
      if (!hostsToRetire.has(key)) hostsToRetire.set(key, entry.host);
    }
    const retirements: Promise<void>[] = [];
    for (const [key, host] of hostsToRetire) {
      host.notifySubscribersOfForcedRetire('CodexAgent.dispose()');
      retirements.push(this.beginHostRetirement(key, host, 'CodexAgent.dispose()'));
    }
    for (const key of this.hosts.keys()) {
      this.hostGenerations.set(key, (this.hostGenerations.get(key) ?? 0) + 1);
    }
    this.hosts.clear();
    this.hostPromises.clear();
    this.hostCredentialModes.clear();
    this.hostEffectiveCredentialModes.clear();
    this.hostSessionBindingLeases.clear();
    this.hostCredentialModeSwitches.clear();
    // 进程重启后 server 端 in-memory enablement 会丢, 重置 push flag 让下次 ensure 再 push 一次
    this.memoryOverridePushedByHost.clear();
    // codexHome 也跟着 host 走: 下次 ensureStarted() 会用新 server 的返回值重新填,
    // 防止用户中途切 CODEX_HOME (改 auth / 重登) 后这边还拿着老路径。
    this.codexHome = null;
    await skillDiscoveryRetirement;
    await memoryPrepSettlement;
    if (retirements.length > 0) {
      // 并发 shutdown — 互不依赖, 一起更快收完。失败不阻断其他。
      await Promise.allSettled(retirements);
    }
    // dispose 完毕 → 重置 seq, 下次 createHost 重新从 1 开始计数 (logout/切账号场景)
    this.createHostSeqByKey.clear();
  }

  /**
   * 本地 Codex 凭证状态变化时只重置 local app-server。
   *
   * 远端 host 使用 remote daemon / remote 用户配置；本地 key、OAuth 或 proxy 注入状态变化
   * 不应该 retire `remote:*` host，否则远端 session 会绕过 Session.close 留下 stale 状态。
   */
  async disposeLocalHostForCredentialChange(reason = 'CodexAgent local credential state changed'): Promise<void> {
    const switchGuard = await this.beginLocalHostCredentialChange(reason);
    await switchGuard.finalize();
  }

  /**
   * 本地 Codex OAuth/logout 失效时强制收掉共享 local host 与独立 control-plane hosts。
   *
   * 这些 host 都持有本机凭证，账号边界变化后不能继续复用；remote hosts 使用远端
   * 用户配置，不在本次清理范围内。
   */
  async forceDisposeLocalHostForAuthChange(
    reason = 'CodexAgent local auth changed',
    options: {
      preserveExternalAuth?: boolean;
      /** Default adapter failure does not prove that a separately selected account failed. */
      preserveSubscriptionAccounts?: boolean;
    } = {},
  ): Promise<void> {
    const keys = new Set<string>([hostKey(), codexLocalAuthHostIdentity(hostKey(), 'isolated')]);
    for (const key of this.hosts.keys()) {
      if (
        key.startsWith('local-account:openai:') || isLocalControlPlaneHostKey(key) ||
        isLocalForkHostKey(key) ||
        isLocalReviewHostKey(key) ||
        isLocalCustomContextHostKey(key) ||
        // 受邀者任务的 app-server 用本机用户的登录：登出 / 换号后同样立即退役。
        key.startsWith(LOCAL_GUEST_HOST_PREFIX)
      ) keys.add(key);
    }
    for (const key of this.hostPromises.keys()) {
      if (
        key.startsWith('local-account:openai:') || isLocalControlPlaneHostKey(key) ||
        isLocalForkHostKey(key) ||
        isLocalReviewHostKey(key) ||
        isLocalCustomContextHostKey(key) ||
        // 受邀者任务的 app-server 用本机用户的登录：登出 / 换号后同样立即退役。
        key.startsWith(LOCAL_GUEST_HOST_PREFIX)
      ) keys.add(key);
    }
    await Promise.all(Array.from(keys).filter((key) => {
      if (options.preserveExternalAuth && key.endsWith(':external-auth')) return false;
      const host = this.hosts.get(key);
      return !options.preserveSubscriptionAccounts || !(
        (host && this.subscriptionAccountHosts.has(host)) ||
        this.hostPromises.get(key)?.nativeSubscriptionAccount
      );
    }).map((key) =>
      this.retireHostKey(key, reason, {
        failIfActive: false,
        logPrefix: 'codex local auth restart',
        throwOnShutdownFailure: key.startsWith('local-account:'),
      })));
  }

  async disposeAccountHosts(providerId: string): Promise<void> {
    const prefix = `local-account:${providerId}:`;
    const keys = new Set([...this.hosts.keys(), ...this.hostPromises.keys()]);
    await Promise.all([...keys].filter((key) => key.startsWith(prefix)).map((key) =>
      this.retireHostKey(key, 'Codex account credentials changed', { failIfActive: false, logPrefix: 'codex account', throwOnShutdownFailure: true })));
  }

  /** Release a stale SSH connection after its daemon was explicitly restarted. */
  async disposeRemoteHostAfterRestart(remoteHostId: string): Promise<void> {
    await this.retireHostKey(hostKey(remoteHostId), 'SSH Codex daemon restarted', {
      failIfActive: true,
      logPrefix: 'codex remote restart',
      throwOnShutdownFailure: true,
    });
  }

  private async disposeLocalHostForCredentialChangeUnlocked(key: string, reason: string): Promise<void> {
    await this.retireHostKey(key, reason, {
      failIfActive: true,
      logPrefix: 'codex local credential restart',
    });
  }

  private beginHostRetirement(key: string, host: AppServerHost, reason: string): Promise<void> {
    const existing = this.retiringHosts.get(key);
    if (existing?.host === host && existing.promise) return existing.promise;
    const entry = existing?.host === host ? existing : {
      host,
      generation: this.hostGenerations.get(key) ?? 0,
      promise: null as Promise<void> | null,
    };
    const promise = Promise.resolve().then(() => host.retire(reason, { throwOnTransportError: true }));
    entry.promise = promise;
    this.hostRetirementResults.set(host, promise);
    this.retiringHosts.set(key, entry);
    // 失败保留 key/Host 屏障；下次请求可重查迟到的 exit，不自动重试或另启 writer。
    void promise.then(() => {
      if (this.retiringHosts.get(key) === entry) this.retiringHosts.delete(key);
    }, () => {
      if (entry.promise === promise) entry.promise = null;
    });
    return promise;
  }

  private async retireHostKey(
    key: string,
    reason: string,
    opts: {
      failIfActive: boolean;
      logPrefix: string;
      /** Optional identity fence for delayed cleanup from an older handle. */
      expectedHost?: AppServerHost;
      expectedGeneration?: number;
      /** Propagate shutdown failure to callers that must not mutate persisted state afterward. */
      throwOnShutdownFailure?: boolean;
      /** Refuse (counting an in-flight creation as active) before cancelling or mutating anything. */
      rejectBeforeMutation?: boolean;
    },
  ): Promise<void> {
    const retiring = this.retiringHosts.get(key);
    if (retiring
      && (!opts.expectedHost || opts.expectedHost === retiring.host)
      && (opts.expectedGeneration === undefined || opts.expectedGeneration === retiring.generation)) {
      try {
        await this.beginHostRetirement(key, retiring.host, reason);
      } catch (error) {
        if (opts.throwOnShutdownFailure) throw error;
      }
      return;
    }
    let expectedGeneration = opts.expectedGeneration;
    const matchesExpectedHost = (): boolean => {
      if (opts.expectedHost && this.hosts.get(key) !== opts.expectedHost) return false;
      if (
        expectedGeneration !== undefined &&
        (this.hostGenerations.get(key) ?? 0) !== expectedGeneration
      ) {
        return false;
      }
      return true;
    };
    if (!matchesExpectedHost()) {
      this.deps.logger.warn(`${opts.logPrefix}: stale host cleanup skipped`, {
        key,
        reason,
      });
      return;
    }
    // 本地配置变更守卫(allLocalHosts)的拒绝必须发生在任何状态改动之前:下面处理 in-flight 创建时会
    // 推进 key 代次并摘掉 hostPromises,若之后才因 active 抛错,正在创建的 host 会以「superseded」
    // 失败,等于一次被拒绝的退役仍然打掉了正在启动的会话。in-flight 创建本身也算 active(与守卫
    // assertIdle 口径一致)。只对该守卫生效:远程 daemon 重启清理同样 failIfActive,却依赖取消
    // 模型发现等占用的 in-flight 创建(review #6396)。
    if (opts.failIfActive && opts.rejectBeforeMutation) {
      const host = this.hosts.get(key);
      const activeUseCount = (host
        ? this.hostActiveUseCount(key, host)
        : (this.hostSessionBindingLeases.get(key) ?? 0))
        + (this.hostPromises.has(key) ? 1 : 0);
      if (activeUseCount > 0) {
        throw new Error(
          `Cannot restart local Codex host while ${activeUseCount} active Codex session(s) are attached`,
        );
      }
    }
    const inflight = this.hostPromises.get(key);
    if (inflight) {
      const bumpedGeneration = this.bumpHostGeneration(key);
      if (expectedGeneration !== undefined) expectedGeneration = bumpedGeneration;
      this.hostPromises.delete(key);
      try {
        await Promise.race([
          inflight.promise.catch(() => undefined),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('local hostPromise timeout in credential restart (1500ms)')), 1500),
          ),
        ]);
      } catch (e) {
        this.deps.logger.warn(`${opts.logPrefix}: hostPromise await skipped`, {
          message: (e as Error).message,
        });
      }
      // The in-flight entry may have been replaced while we waited for it.
      // Never let an old handle's delayed cleanup delete the newer host.
      if (!matchesExpectedHost()) {
        this.deps.logger.warn(`${opts.logPrefix}: stale host cleanup skipped after await`, {
          key,
          reason,
        });
        return;
      }
    }

    const host = this.hosts.get(key);
    const activeUseCount = host
      ? this.hostActiveUseCount(key, host)
      : (this.hostSessionBindingLeases.get(key) ?? 0);
    if (opts.failIfActive && activeUseCount > 0) {
      throw new Error(
        `Cannot restart local Codex host while ${activeUseCount} active Codex session(s) are attached`,
      );
    }
    if (!opts.failIfActive && activeUseCount > 0) {
      this.deps.logger.warn(`${opts.logPrefix}: retiring host with active sessions`, {
        key,
        activeUseCount,
      });
      // 强杀 host 不走 Session.close —— 先把终态 transport error 广播给订阅者,
      // 让每个 session 自己收口 turn 状态 (isTurnInFlight→false + 补发 isRunning:false)。
      // 不广播的话上层 busy 判定永久 stale:输入排队不派发、Stop 的 abort 锁解不开、
      // 凭证切换 busy 重试风暴 (2026-07-19 auth app_session_terminated 实排)。
      host?.notifySubscribersOfForcedRetire(reason);
    }

    const retirement = host ? this.beginHostRetirement(key, host, reason) : undefined;
    this.hosts.delete(key);
    this.hostPromises.delete(key);
    this.hostCredentialModes.delete(key);
    this.hostEffectiveCredentialModes.delete(key);
    this.hostSessionBindingLeases.delete(key);
    this.memoryOverridePushedByHost.delete(key);
    if (key === hostKey()) this.codexHome = null;
    this.createHostSeqByKey.delete(key);
    this.bumpHostGeneration(key);
    if (!host) return;
    try {
      await retirement;
    } catch (error) {
      this.deps.logger.warn(`${opts.logPrefix}: host shutdown failed`, {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
      if (opts.throwOnShutdownFailure) throw error;
    }
  }

  // ── Memory 实现 ────────────────────────────────────────────────────────
  // 范围: codex Feature::MemoryTool ("memories", 实验性, 默认关)。
  // 控制走 experimentalFeature/enablement/set (in-memory 进程级 + 自动热重载所有 live thread),
  // 不写 config.toml 文件; 数据落 <CODEX_HOME>/memories/ + state_*.sqlite。

  /** Read acknowledged local session state without starting or contacting an app-server. */
  readAppliedMemoryStatus(): MemoryStatus | null {
    let enabled: boolean | undefined;
    for (const [key, host] of this.hosts) {
      if (!host.activeSubscriptions || !isLocalMemorySessionHostKey(key)) continue;
      const applied = this.memoryOverridePushedByHost.get(key);
      if (!applied || applied.process !== host.writerCandidate || (enabled !== undefined && enabled !== applied.enabled)) {
        return null;
      }
      enabled = applied.enabled;
    }
    return enabled === undefined ? null : { enabled, source: 'host-runtime' };
  }

  async getMemoryStatus(): Promise<MemoryStatus> {
    // config/read 返回的 effective config 已经把 in-memory enablement 合并进去了
    // (config_processor.rs:99-110), 所以 setMemory 后立刻 read 也能看到新值
    try {
      return await this.withHostOperation(() => this.getUtilityHost(), async (host, key) => {
        // app-server 重启后 in-memory enablement 会丢, server 端回到 config.toml 默认值 (memories=false);
        // 读之前先把 maker 端持久化的 memoryOverride 同步过去, 否则 Settings 界面显示的是 server 默认值,
        // 不是用户上次保存的设置。ensureMemoryOverridePushed 内部用 memoryOverridePushed 去重, 已 push 是 no-op。
        await host.ensureStarted();
        await this.ensureMemoryOverridePushed(host, key).catch((e) => {
          this.deps.logger.warn('codex.getMemoryStatus: ensureMemoryOverridePushed failed', {
            error: e instanceof Error ? e.message : String(e),
          });
        });
        type ConfigReadResp = { config?: { features?: { memories?: boolean } } };
        const resp = await host.request<ConfigReadResp>(Method.ConfigRead, { includeLayers: false });
        const enabled = resp.config?.features?.memories ?? false;
        return {
          enabled,
          // memoryOverride 没设过时 enabled 来自 config.toml + server 默认, 算 'user-config';
          // host 显式覆盖过算 'host-runtime'
          source: this.memoryOverride === undefined ? 'user-config' : 'host-runtime',
        };
      });
    } catch (err) {
      if (err instanceof AgentNotAuthenticatedError) {
        // 未授权 → host 起不来, 报推断值 (codex 默认 false)
        return {
          enabled: this.memoryOverride ?? false,
          source: this.memoryOverride === undefined ? 'agent-default' : 'host-runtime',
        };
      }
      throw err;
    }
  }

  async setMemory(enabled: boolean, options?: {
    changedHostsOnly?: boolean;
    beforeDispatch?: () => void;
  }): Promise<MemorySetResult> {
    const log = this.deps.logger.child('codex/setMemory');
    log.info('setMemory ▶', { from: this.memoryOverride, to: enabled });
    this.memoryOverride = enabled;
    // A refresh already owns admission; the replacement host will read this override.
    if (this.hostCredentialModeSwitches.has(LOCAL_MCP_REFRESH_KEY)) return { effective: 'next-session' };
    // 立即 push, 让所有 live thread 通过 server 端 reload_user_config 拿到新值
    try {
      const localSessionHosts = Array.from(this.hosts.entries()).filter(([key, host]) => {
        if (!isLocalMemorySessionHostKey(key)) return false;
        if (!options?.changedHostsOnly) return true;
        const applied = this.memoryOverridePushedByHost.get(key);
        return applied?.enabled !== enabled || applied.process !== host.writerCandidate;
      });
      if (localSessionHosts.length === 0) {
        log.info('setMemory ◀ no live app-server, will apply on next session');
        return { effective: 'next-session' };
      }
      await Promise.all(localSessionHosts.map(async ([key, host]) => {
        // Only thread-serving local hosts receive Maker Memory. Remote hosts own
        // their native setting; model-list control-plane hosts have no live threads.
        const generation = this.hostGenerations.get(key);
        const release = this.acquireHostSessionBindingLease(key);
        const ticket = {};
        try {
          let dispatchedProcess: object | undefined;
          const assertDispatch = options?.beforeDispatch;
          await host.request(Method.ExperimentalFeatureEnablementSet, {
            enablement: { memories: enabled },
          }, { beforeDispatch: process => {
            if (assertDispatch) {
              assertDispatch();
              if (this.hosts.get(key) !== host || this.hostGenerations.get(key) !== generation) {
                throw new Error('Codex memory target changed before dispatch');
              }
              this.guardedMemoryDispatches.set(host, ticket);
              this.memoryOverridePushedByHost.delete(key);
            }
            dispatchedProcess = process;
          } });
          const process = host.writerCandidate;
          // Every acknowledgement belongs to the client that received the RPC.
          if (process && process === dispatchedProcess && (!assertDispatch || (
              this.guardedMemoryDispatches.get(host) === ticket
              && this.hosts.get(key) === host && this.hostGenerations.get(key) === generation))) {
            this.memoryOverridePushedByHost.set(key, { enabled, process });
          }
          return key;
        } finally {
          if (this.hostGenerations.get(key) === generation) release();
        }
      }));
      log.info('setMemory ◀ pushed to app-server, hot-reloaded all live threads');
      return { effective: 'immediate' };
    } catch (err) {
      if (err instanceof AgentNotAuthenticatedError) {
        // 未授权 → host 起不来, 但 memoryOverride 已记下, 等下次 ensure (startSession 触发) 再 push
        log.warn('setMemory: not authenticated, deferring push to next session');
        if (!options?.beforeDispatch) this.memoryOverridePushedByHost.clear();
        return { effective: 'next-session' };
      }
      // server 端 RPC 失败 → 把 push flag 重置, 下次 ensure 再试
      if (!options?.beforeDispatch) this.memoryOverridePushedByHost.clear();
      throw err;
    }
  }

  async resetMemory(): Promise<MemoryResetResult> {
    const log = this.deps.logger.child('codex/resetMemory');
    log.info('resetMemory ▶');
    return this.withHostOperation(() => this.getUtilityHost(), async (host) => {
      // server 端清 <CODEX_HOME>/memories/ 目录 + state_*.sqlite 的 memory stage 数据;
      // 不影响各 thread 的 memory_mode (用户随后改 thread/memoryMode/set 才动那个)
      await host.request(Method.MemoryReset, {});
      log.info('resetMemory ◀ ok');
      // server 不返回数量统计, removedEntries / removedBytes 留 undefined
      return {};
    });
  }

  /**
   * memoryOverride 同步到 app-server。
   *
   * 调用时机:
   *  - 每次 startSession 调一次 (在 host.ensureStarted 之后)
   *  - 内部已用 memoryOverridePushed 去重, 已 push 同样的值就 no-op
   *
   * 失败语义: 抛错由调用方决定。startSession 那边会 catch + warn + 继续, 不让
   * memory 配置 block 主对话流。
   */
  private async ensureMemoryOverridePushed(
    host: AppServerHost,
    key: string,
    forcedValue?: boolean,
  ): Promise<void> {
    const targetValue = forcedValue ?? this.memoryOverride;
    if (targetValue === undefined) return; // 没设 override 不动 server, 让 server 走自带配置
    const applied = this.memoryOverridePushedByHost.get(key);
    if (applied?.enabled === targetValue && applied.process === host.writerCandidate) return;
    let dispatchedProcess: object | undefined;
    await host.request(Method.ExperimentalFeatureEnablementSet, {
      enablement: { memories: targetValue },
    }, { beforeDispatch: process => { dispatchedProcess = process; } });
    const process = host.writerCandidate;
    if (process && process === dispatchedProcess) {
      this.memoryOverridePushedByHost.set(key, { enabled: targetValue, process });
    }
    this.deps.logger.info('codex: memoryOverride pushed to app-server', {
      memories: targetValue,
    });
  }
}
