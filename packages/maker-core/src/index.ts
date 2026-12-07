/**
 * @cindy/maker-core — Cindy agent 核心抽象层
 *
 * 严格约束：本包零 Electron 依赖。所有 IO（safeStorage / userData / spawn 路径）
 * 由 host 层（apps/desktop/src/main/maker-host/）实现并通过依赖注入传入。
 */

export const VERSION = '0.0.0';
export { standardSpeedRequest, withFastModePolicy } from './agents/shared/fast-mode-policy.js';

// types
export * from './types/index.js';

// interfaces
export * from './interfaces/index.js';

// agents
export * from './agents/index.js';
export {
  CLAUDE_CLI_STATUS_ARGS,
  CLAUDE_LONG_LIVED_TOKEN_FILE,
  CLAUDE_OAUTH_TOKEN_DESCRIPTOR,
  CLAUDE_OAUTH_TOKEN_DESCRIPTOR_ENV,
  claudeConfigDirectory,
  claudeLongLivedTokenFile,
  parseClaudeCliLoginStatus,
  readClaudeCliLoginStatusBySpawn,
  type ClaudeCliLoginStatus,
  type ClaudeLongLivedTokenSource,
  type ReadClaudeCliStatusOptions,
} from './agents/claude-code/cli-login-status.js';
export { workspaceSettingsFiles, parseClaudeSettingsJson } from './agents/claude-code/workspace-settings-guard.js';
export {
  matchesClaudeProjectDirName,
  parseClaudeToolResultPath,
  sanitizeClaudeProjectKey,
  type ClaudeToolResultPathMatch,
} from './agents/claude-code/claude-projects-fs.js';
export * from './agents/pi/managed-command.js';
export { isCindyTodoWriteEnabled } from './agents/pi/cindy-plan-source.js';
export { verifyPiResponsesCompletion } from './agents/pi/responses-completion.js';
export { evaluatePiProjectTrust, piProjectKey } from './agents/pi/project-trust.js';
export {
  assertReviewMessageContentPaths,
  buildReviewReadGrants,
  pathIsWithinReviewGrant,
  reviewFileLinkLayoutIsSafe,
  resolveReviewReadPath,
  type ReviewReadGrant,
} from './agents/shared/review-read-scope.js';
export { isReviewSensitiveCredentialPath, isSensitiveCredentialPath } from './agents/shared/sensitive-credential-paths.js';
export {
  buildStartupContextFootprint,
  deriveContextSessionMode,
  measureContextBlocks,
  measureMcpToolListBytes,
  measureUtf8Bytes,
  type ContextBlockFootprint,
  type ContextFootprintEngine,
  type ContextFootprintSessionMode,
  type McpToolSchemaFootprint,
  type StartupContextFootprint,
} from './agents/shared/context-footprint.js';
export {
  CONTEXT_CAPABILITY_ENGINES,
  CONTEXT_CAPABILITY_MATRIX,
  CONTEXT_SESSION_TYPES,
  lookupContextCapability,
  type CapabilityAvailability,
  type ContextCapabilityRow,
  type ContextSessionType,
  type ToolLoadingMode,
} from './agents/shared/context-capability-matrix.js';

// codex app-server transport interface — host 实现自定义 transport (e.g. SSH-bridged
// for remote codex) 时需要这个接口形状。
export type {
  Transport as CodexAppServerTransport,
  LineHandler as CodexAppServerLineHandler,
  StderrHandler as CodexAppServerStderrHandler,
  CloseHandler as CodexAppServerCloseHandler,
  TransportCloseInfo as CodexAppServerCloseInfo,
} from './agents/codex/app-server/transport.js';
export { AppServerClient as CodexAppServerClient, AppServerResponseError } from './agents/codex/app-server/client.js';
export { listCodexModels } from './agents/codex/app-server/list-models.js';
export type {
  CodexModelListResponse,
  CodexModelListItem,
  DynamicToolCallResponse,
} from './agents/codex/app-server/protocol.js';

// pi transport interface — host 实现自定义 transport (SSH-bridged remote pi) 时需要。
export type {
  PiTransport,
  PiTransportCloseInfo,
  PiLineHandler,
  PiCloseHandler,
  PiOversizedFrameHandler,
} from './agents/pi/transport.js';
// pi 远端 agentHome 文件操作原语(host 经 SSH 实现)。
export type { ClaudeSubagentTaskRegistration, ClaudeSubagentTaskUsage, PiRemoteFileOps } from './agents/base-agent.js';
// 设备托管会话的链路往来快照(host 的任务隧道记录)。
export type { AppliedRemoteRuntimeSelection, DeviceHostedLinkActivity } from './agents/base-agent.js';

// core
export { withAsyncQuestionChannelReply, type AsyncQuestionChannelReply } from './agents/shared/async-user-questions.js';
export * from './session.js';
export * from './session-send-outcome.js';
export * from './maker.js';
export * from './types/context-usage.js';

// maker memory (cross-agent shared workdir-scoped memory)
export * from './memory/types.js';
export {
  MemoryStorage,
  sanitizeWorkdir,
  buildMemoryScopeKey,
  buildBotMemoryScopeKey,
  parseBotMemoryScopeKey,
  memoryScopeDirName,
  buildFilename,
  parseFilename,
  isSafeMemoryMarkdownFilename,
  validateSlug,
  SSH_SCOPE_KEY_PREFIX,
  type MemoryStorageMeta,
} from './memory/storage.js';
export {
  resolveMemoryScopeKey,
  __clearMemoryScopeKeyCacheForTests,
  type GitProbe,
  type ResolveMemoryScopeKeyDeps,
} from './memory/scope-resolver.js';
export { MemoryFts } from './memory/fts.js';
export {
  MakerMemoryStore,
  type MakerMemoryStoreDeps,
  type ConsolidateOptions,
  type ConsolidateResult,
} from './memory/store.js';
export {
  createMakerMemoryManagerForHost,
  attachAgentsToMakerMemory,
  type MakerMemoryHostContext,
  type MemoryHostSession,
} from './memory/host-factory.js';
export {
  MakerMemoryManager,
  MEMORY_STORAGE_MIGRATION_RECEIPT,
  type MakerMemoryManagerDeps,
  type MakerMemoryState,
  type SetEnabledResult,
  type SqliteFactory,
} from './memory/manager.js';
export { isBotMcpServerAllowed } from './agents/shared/bot-runtime-policy.js';
export { resolveAllowedManagedSkills, snapshotManagedSkillGrants } from './agents/shared/managed-skill-policy.js';
export { canonicalSkillPath, filterDisabledSkillEntries, isSkillDisabled, snapshotDisabledSkillPaths } from './agents/shared/skill-activation.js';
export {
  MemoryFlushController,
  DEFAULT_FLUSH_THRESHOLDS,
  type MemoryFlushControllerDeps,
} from './memory/flush-controller.js';
export { MAKER_MEMORY_RULES } from './memory/system-prompt.js';
export { loadMemoryContext, readProjectCoreMemoryIndex } from './memory/context.js';

export { LIBRARY_READ_ROOT, parseLibraryAssetRef, resolveLibraryAssetPath } from './agents/shared/library-native-read.js';
export {
  VoiceCallContext,
  nativeVoiceCallInstructions,
  buildVoiceOpeningGreeting,
  formatVoiceCallHandoffMessage,
  buildRealtimeTranscriptionPrompt,
  sanitizeVoiceCallResultForSpeech,
  summarizeVoiceCallTaskProgress,
  inlineUntrusted,
  fenceQuotedText,
  buildCompactActiveTasksSummary,
  formatVoiceCallErrorResult,
  type NativeVoiceCallReference,
  type VoiceCallActiveTaskSummary,
  type VoiceCallHandoffDelivery,
  type VoiceCallInFlightHandoff,
  type VoiceCallLiveQueueItem,
  type VoiceCallLiveSessionState,
  type VoiceCallMainChatTurn,
  type VoiceCallPendingInteractionSummary,
  type VoiceCallTaskErrorKind,
  type VoiceCallTaskProgress,
  type VoiceCallTaskProgressEvent,
  type VoiceCallRecord,
  type VoiceCallTurn,
  type VoiceCallHandoff,
} from './voice-call.js';

export { ASYNC_QUESTION_ANSWER, SUPERSEDE_ASYNC_QUESTIONS, isolatedBotProfile } from './agents/base-agent.js';
