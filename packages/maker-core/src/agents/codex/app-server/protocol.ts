import type {
  AccountCreditsSnapshot,
  AccountRateLimitsResponse,
  AccountRateLimitSnapshot,
  AccountRateLimitWindow,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
} from '../../../types/account-rate-limits.js';

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type IncomingMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

export const JSONRPC_ERROR_CODE = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  OVERLOADED: -32001,
} as const;

export interface ClientInfo {
  name: string;
  title?: string;
  version: string;
}

export interface InitializeCapabilities {
  experimentalApi?: boolean;
  optOutNotificationMethods?: string[];
}

export interface InitializeParams {
  clientInfo: ClientInfo;
  capabilities?: InitializeCapabilities;
}

export interface InitializeResponse {
  userAgent: string;
  codexHome: string;
  platformFamily?: string;
  platformOs?: string;
  [k: string]: unknown;
}

export interface CodexModelListItem {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: Array<{
    reasoningEffort: ReasoningEffort;
    description: string;
  }>;
  defaultReasoningEffort: ReasoningEffort;
  additionalSpeedTiers: string[];
  serviceTiers: Array<{ id: string; name: string; description: string }>;
  inputModalities?: string[];
  isDefault: boolean;
  [k: string]: unknown;
}

export interface CodexModelListParams {
  cursor?: string | null;
  limit?: number | null;
  includeHidden?: boolean | null;
}

export interface CodexMcpServerStatus {
  name: string;
  tools: Record<string, unknown>;
  runtimeStatus?: 'notStarted' | 'starting' | 'connected' | 'authenticationRequired' | 'failed' | 'cancelled' | 'disabled' | null;
  [k: string]: unknown;
}

export interface McpServerStartupStatusNotification {
  method: 'mcpServer/startupStatus/updated';
  params: {
    threadId: string | null;
    name: string;
    status: 'starting' | 'ready' | 'failed' | 'cancelled';
    failureReason?: 'reauthenticationRequired' | (string & {}) | null;
  };
}

export interface McpServerOauthLoginResponse {
  authorizationUrl: string;
  loginId: string;
}

export interface McpServerOauthLoginCompletedNotification {
  method: 'mcpServer/oauthLogin/completed';
  params: { name: string; threadId?: string | null; loginId?: string | null; success: boolean };
}

export interface CodexMcpServerStatusListResponse {
  data: CodexMcpServerStatus[];
  nextCursor: string | null;
}

export interface CodexModelListResponse {
  data: CodexModelListItem[];
  nextCursor: string | null;
}

export type AskForApproval = 'untrusted' | 'on-request' | 'on-failure' | 'never';

export type ApprovalsReviewer = 'user' | 'auto_review' | 'guardian_subagent';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export type ReasoningSummary = 'auto' | 'concise' | 'detailed' | 'none';

export type ServiceTier = 'default' | 'fast' | 'priority' | 'flex' | 'ultrafast';

export interface ThreadStartParams {
  model?: string;
  modelProvider?: string;
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: AskForApproval;
  approvalsReviewer?: ApprovalsReviewer;
  permissions?: string;
  sandbox?: SandboxMode;
  config?: Record<string, unknown>;
  serviceTier?: ServiceTier | null;
  baseInstructions?: string;
  developerInstructions?: string;
  dynamicTools?: DynamicToolSpec[] | null;
  [k: string]: unknown;
}

export interface ThreadStartResponse {
  thread: { id: string; [k: string]: unknown };
  model: string;
  modelProvider: string;
  cwd: string;
  runtimeWorkspaceRoots?: string[];
  activePermissionProfile?: { id: string; extends?: string | null };
  reasoningEffort?: ReasoningEffort | null;
  serviceTier?: ServiceTier | null;
  [k: string]: unknown;
}

export type UserInput =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string }
  | { type: 'localImage'; path: string }
  | { type: 'localAudio'; path: string }
  | { type: 'skill'; name: string; path: string }
  | { type: 'mention'; name: string; path: string };

export interface CollaborationModeParam {
  mode: 'plan' | 'default';
  settings: {
    model: string;
    reasoning_effort: ReasoningEffort | null;
    developer_instructions: string | null;
  };
}

export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  runtimeWorkspaceRoots?: string[];
  model?: string;
  effort?: ReasoningEffort;
  summary?: ReasoningSummary;
  cwd?: string;
  approvalPolicy?: AskForApproval;
  approvalsReviewer?: ApprovalsReviewer;
  permissions?: string;
  serviceTier?: ServiceTier | null;
  sandboxPolicy?: SandboxPolicy;
  collaborationMode?: CollaborationModeParam;
  [k: string]: unknown;
}

export interface TurnStartResponse {
  turn: { id: string; [k: string]: unknown };
  serviceTier?: ServiceTier | null;
  [k: string]: unknown;
}

export interface TurnSteerParams {
  threadId: string;
  input: UserInput[];
  expectedTurnId: string;
  [k: string]: unknown;
}

export interface TurnSteerResponse {
  turnId: string;
  [k: string]: unknown;
}

export interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}

export type TurnInterruptResponse = Record<string, unknown>;

export interface ThreadResumeParams {
  threadId: string;
  model?: string;
  modelProvider?: string;
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: AskForApproval;
  approvalsReviewer?: ApprovalsReviewer;
  permissions?: string;
  sandbox?: SandboxMode;
  config?: Record<string, unknown>;
  serviceTier?: ServiceTier | null;
  developerInstructions?: string;
  excludeTurns?: boolean;
  [k: string]: unknown;
}

export interface ThreadResumeResponse {
  thread: { id: string; [k: string]: unknown };
  model: string;
  modelProvider: string;
  cwd: string;
  runtimeWorkspaceRoots?: string[];
  activePermissionProfile?: { id: string; extends?: string | null };
  approvalPolicy: AskForApproval;
  sandbox: SandboxPolicy;
  reasoningEffort?: ReasoningEffort | null;
  serviceTier?: ServiceTier | null;
  [k: string]: unknown;
}

export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess?: boolean }
  | {
      type: 'workspaceWrite';
      writableRoots?: string[];
      networkAccess?: boolean;
      excludeTmpdirEnvVar?: boolean;
      excludeSlashTmp?: boolean;
    }
  | { type: 'externalSandbox'; networkAccess?: 'restricted' | 'enabled' };

export interface ThreadForkParams {
  threadId: string;
  lastTurnId?: string;
  path?: string;
  persistExtendedHistory?: boolean;
  model?: string;
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: AskForApproval;
  approvalsReviewer?: ApprovalsReviewer;
  permissions?: string;
  sandbox?: SandboxMode;
  config?: Record<string, unknown>;
  excludeTurns?: boolean;
  [k: string]: unknown;
}

export interface ThreadForkResponse {
  thread: { id: string; [k: string]: unknown };
  model: string;
  modelProvider: string;
  [k: string]: unknown;
}

export interface ThreadRollbackParams {
  threadId: string;
  numTurns: number;
}

export interface ThreadTurnsListParams {
  threadId: string;
  cursor?: string;
  limit: number;
  sortDirection: 'desc';
  itemsView: 'notLoaded';
}

export interface ThreadTurnsListResponse {
  data: Array<{ id: string; status: string; startedAt?: number | null }>;
  nextCursor: string | null;
}

export interface ThreadRollbackResponse {
  thread: { id: string; [k: string]: unknown };
  [k: string]: unknown;
}

export interface ThreadUnsubscribeParams {
  threadId: string;
}

export type ThreadUnsubscribeStatus = 'notLoaded' | 'notSubscribed' | 'unsubscribed';

export interface ThreadUnsubscribeResponse {
  status: ThreadUnsubscribeStatus;
}

export interface ThreadSettingsUpdateParams {
  threadId: string;
  model?: string;
  approvalsReviewer?: ApprovalsReviewer;
  serviceTier?: ServiceTier | null;
  effort?: ReasoningEffort;
}

export type ThreadSettingsUpdateResponse = Record<string, unknown>;

export interface ThreadSettings {
  serviceTier?: ServiceTier | null;
  model?: string;
  modelProvider?: string;
  effort?: ReasoningEffort | null;
  [k: string]: unknown;
}

export interface ThreadSettingsUpdatedNotification {
  method: 'thread/settings/updated';
  params: {
    threadId: string;
    threadSettings: ThreadSettings;
  };
}

export interface SkillsListParams {
  cwds?: string[];
  forceReload?: boolean;
  perCwdExtraUserRoots?: Array<{ cwd: string; extraUserRoots: string[] }> | null;
}

export type SkillScope = 'user' | 'repo' | 'system' | 'admin';

export interface SkillInterface {
  displayName?: string;
  shortDescription?: string;
  iconSmall?: string;
  iconLarge?: string;
  brandColor?: string;
  defaultPrompt?: string;
}

export interface SkillDependencies {
  tools: Array<{
    type: string;
    value: string;
    description?: string;
    transport?: string;
    command?: string;
    url?: string;
  }>;
}

export interface SkillMetadata {
  name: string;
  description: string;
  shortDescription?: string;
  interface?: SkillInterface;
  dependencies?: SkillDependencies;
  path: string;
  scope: SkillScope;
  enabled: boolean;
}

export interface SkillErrorInfo {
  path: string;
  message: string;
}

export interface SkillsListEntry {
  cwd: string;
  skills: SkillMetadata[];
  errors: SkillErrorInfo[];
}

export interface SkillsListResponse {
  data: SkillsListEntry[];
}

export interface CommandExecutionRequestApprovalParams {
  kind?: 'command' | 'humanCommand' | 'writeStdin';
  environmentId?: string | null;
  networkApprovalContext?: { host: string; protocol: string } | null;
  threadId: string;
  turnId: string;
  itemId: string;
  approvalId?: string | null;
  reason?: string | null;
  command?: string | null;
  cwd?: string | null;
  availableDecisions?: unknown[] | null;
  [k: string]: unknown;
}

export interface FileChangeRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
  [k: string]: unknown;
}

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export interface CommandExecutionRequestApprovalResponse {
  decision: ApprovalDecision;
}

export interface FileChangeRequestApprovalResponse {
  decision: ApprovalDecision;
}

export type McpServerElicitationAction = 'accept' | 'decline' | 'cancel';

export type McpServerElicitationRequestParams = {
  threadId: string;
  turnId: string | null;
  serverName: string;
} & (
  | {
      mode: 'form' | 'openai/form' | 'openaiForm';
      _meta: unknown | null;
      message: string;
      requestedSchema: unknown;
    }
  | {
      mode: 'url';
      _meta: unknown | null;
      message: string;
      url: string;
      elicitationId: string;
    }
);

export interface McpServerElicitationRequestResponse {
  action: McpServerElicitationAction;
  content: unknown | null;
  _meta: unknown | null;
}

export interface PermissionsRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId?: string | null;
  reason?: string | null;
  permissions: unknown;
  [k: string]: unknown;
}

export type PermissionsApprovalScope = 'turn' | 'session';

export interface PermissionsRequestApprovalResponse {
  permissions: Record<string, unknown> | unknown;
  scope: PermissionsApprovalScope;
}

export interface ToolRequestUserInputOption {
  label: string;
  description: string;
}

export interface ToolRequestUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: ToolRequestUserInputOption[] | null;
}

export interface ToolRequestUserInputParams {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: ToolRequestUserInputQuestion[];
  isBlocking?: boolean;
  autoResolutionMs?: number | null;
}

export interface ToolRequestUserInputAnswer {
  answers: string[];
}

export interface ToolRequestUserInputResponse {
  answers: Record<string, ToolRequestUserInputAnswer | undefined>;
}

export interface ServerRequestResolvedNotification {
  method: 'serverRequest/resolved';
  params: {
    threadId: string;
    requestId: JsonRpcId;
  };
}

export interface DynamicToolSpec {
  type: 'function';
  name: string;
  description: string;
  inputSchema: unknown;
  deferLoading?: boolean;
}

export type DynamicToolCallOutputContentItem =
  | { type: 'inputText'; text: string }
  | { type: 'inputImage'; imageUrl: string };

export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  namespace: string | null;
  tool: string;
  arguments: unknown;
}

export interface DynamicToolCallResponse {
  contentItems: DynamicToolCallOutputContentItem[];
  success: boolean;
}

export interface ThreadStartedNotification {
  method: 'thread/started';
  params: {
    thread: {
      id: string;
      parentThreadId?: string | null;
      [k: string]: unknown;
    };
    [k: string]: unknown;
  };
}

export interface TurnStartedNotification {
  method: 'turn/started';
  params: { threadId: string; turn: { id: string; [k: string]: unknown }; [k: string]: unknown };
}

export interface TurnDiffUpdatedNotification {
  method: 'turn/diff/updated';
  params: {
    threadId: string;
    turnId: string;
    diff: string;
    cindyOmitted?: 'oversized';
    [k: string]: unknown;
  };
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';

export type CodexErrorInfo =
  | 'contextWindowExceeded'
  | 'sessionBudgetExceeded'
  | 'usageLimitExceeded'
  | 'rateLimitExceeded'
  | 'serverOverloaded'
  | 'cyberPolicy'
  | 'misalignmentPolicyViolation'
  | 'internalServerError'
  | 'unauthorized'
  | 'badRequest'
  | 'threadRollbackFailed'
  | 'sandboxError'
  | 'other'
  | { httpConnectionFailed: { httpStatusCode?: number | null } }
  | { responseStreamConnectionFailed: { httpStatusCode?: number | null } }
  | { responseStreamDisconnected: { httpStatusCode?: number | null } }
  | { responseTooManyFailedAttempts: { httpStatusCode?: number | null } }
  | { activeTurnNotSteerable: { turnKind?: unknown } };

export function codexErrorInfoTag(info: CodexErrorInfo | null | undefined): string | undefined {
  if (typeof info === 'string') return info;
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const keys = Object.keys(info);
    return keys.length === 1 ? keys[0] : undefined;
  }
  return undefined;
}

export interface TurnError {
  message: string;
  codexErrorInfo?: CodexErrorInfo | null;
  additionalDetails?: string | null;
}

export interface TurnCompletedNotification {
  method: 'turn/completed';
  params: {
    threadId: string;
    turn: {
      id: string;
      status: TurnStatus;
      error?: TurnError | null;
      startedAt?: number | null;
      completedAt?: number | null;
      durationMs?: number | null;
      items?: unknown[];
      [k: string]: unknown;
    };
  };
}

export interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ThreadTokenUsageUpdatedNotification {
  method: 'thread/tokenUsage/updated';
  params: {
    threadId: string;
    turnId: string;
    tokenUsage: {
      total: TokenUsageBreakdown;
      last: TokenUsageBreakdown;
      modelContextWindow?: number | null;
    };
  };
}

export interface ItemStartedNotification {
  method: 'item/started';
  params: { threadId: string; turnId: string; item: ItemEnvelope; startedAtMs?: number };
}

export interface ItemUpdatedNotification {
  method: 'item/updated';
  params: { threadId: string; turnId: string; item: ItemEnvelope };
}

export interface ItemCompletedNotification {
  method: 'item/completed';
  params: { threadId: string; turnId: string; item: ItemEnvelope; completedAtMs?: number };
}

export interface AgentMessageDeltaNotification {
  method: 'item/agentMessage/delta';
  params: { threadId: string; turnId: string; itemId: string; delta: string };
}

export type PlanEntryStatus = 'pending' | 'in_progress' | 'completed';

export interface PlanEntry {
  step: string;
  status: PlanEntryStatus;
}

export interface TurnPlanUpdatedNotification {
  method: 'turn/plan/updated';
  params: {
    threadId?: string;
    turnId: string;
    explanation?: string | null;
    plan: PlanEntry[];
  };
}

export interface ReasoningSummaryTextDeltaNotification {
  method: 'item/reasoning/summaryTextDelta';
  params: { threadId: string; turnId: string; itemId: string; delta: string; summaryIndex: number };
}

export interface ReasoningSummaryPartAddedNotification {
  method: 'item/reasoning/summaryPartAdded';
  params: { threadId: string; turnId: string; itemId: string; summaryIndex: number };
}

export interface ReasoningTextDeltaNotification {
  method: 'item/reasoning/textDelta';
  params: { threadId: string; turnId: string; itemId: string; delta: string; contentIndex: number };
}

export type RateLimitWindow = AccountRateLimitWindow;
export type CreditsSnapshot = AccountCreditsSnapshot;
export type RateLimitSnapshot = AccountRateLimitSnapshot;

export interface AccountRateLimitsUpdatedNotification {
  method: 'account/rateLimits/updated';
  params: { rateLimits: RateLimitSnapshot };
}

export type ThreadActiveFlag = 'waitingOnApproval' | 'waitingOnUserInput';

export type ThreadStatus =
  | { type: 'notLoaded' }
  | { type: 'idle' }
  | { type: 'systemError' }
  | { type: 'active'; activeFlags: ThreadActiveFlag[] };

export interface ThreadStatusChangedNotification {
  method: 'thread/status/changed';
  params: { threadId: string; status: ThreadStatus };
}

export interface ErrorNotification {
  method: 'error';
  params: {
    threadId: string;
    turnId: string;
    willRetry: boolean;
    scope?: 'turn' | 'transport';
    error: { message?: string; codexErrorInfo?: CodexErrorInfo | null; [k: string]: unknown };
    [k: string]: unknown;
  };
}

export type GuardianApprovalReviewStatus =
  | 'inProgress'
  | 'approved'
  | 'denied'
  | 'timedOut'
  | 'aborted';
export type GuardianRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type GuardianUserAuthorization = 'unknown' | 'low' | 'medium' | 'high';

export type GuardianCommandSource = 'shell' | 'unifiedExec';
export type GuardianNetworkProtocol = string;

export type GuardianApprovalReviewAction =
  | { type: 'command'; source: GuardianCommandSource; command: string; cwd: string }
  | { type: 'execve'; source: GuardianCommandSource; program: string; argv: string[]; cwd: string }
  | { type: 'applyPatch'; cwd: string; files: string[] }
  | { type: 'networkAccess'; target: string; host: string; protocol: GuardianNetworkProtocol; port: number }
  | {
      type: 'mcpToolCall';
      server: string;
      toolName: string;
      connectorId: string | null;
      connectorName: string | null;
      toolTitle: string | null;
    }
  | { type: 'requestPermissions'; reason: string | null; permissions: Record<string, unknown> };

export interface GuardianApprovalReview {
  status: GuardianApprovalReviewStatus;
  riskLevel: GuardianRiskLevel | null;
  userAuthorization: GuardianUserAuthorization | null;
  rationale: string | null;
}

export interface ItemGuardianApprovalReviewStartedNotification {
  threadId: string;
  turnId: string;
  startedAtMs: number;
  reviewId: string;
  targetItemId: string | null;
  review: GuardianApprovalReview;
  action: GuardianApprovalReviewAction;
}

export interface ItemGuardianApprovalReviewCompletedNotification {
  threadId: string;
  turnId: string;
  startedAtMs: number;
  completedAtMs: number;
  reviewId: string;
  targetItemId: string | null;
  decisionSource: 'agent';
  review: GuardianApprovalReview;
  action: GuardianApprovalReviewAction;
}

export interface GuardianWarningNotification {
  threadId: string;
  message: string;
}

export interface ItemGuardianApprovalReviewStartedServerNotification {
  method: 'item/autoApprovalReview/started';
  params: ItemGuardianApprovalReviewStartedNotification;
}

export interface ItemGuardianApprovalReviewCompletedServerNotification {
  method: 'item/autoApprovalReview/completed';
  params: ItemGuardianApprovalReviewCompletedNotification;
}

export interface GuardianWarningServerNotification {
  method: 'guardianWarning';
  params: GuardianWarningNotification;
}

export interface WarningNotification {
  method: 'warning';
  params: { message: string; threadId?: string | null };
}

export interface ItemEnvelope {
  id: string;
  type: string;
  [k: string]: unknown;
}

export type ServerNotification =
  | ThreadStartedNotification
  | TurnStartedNotification
  | TurnDiffUpdatedNotification
  | TurnCompletedNotification
  | ThreadTokenUsageUpdatedNotification
  | ItemStartedNotification
  | ItemUpdatedNotification
  | ItemCompletedNotification
  | AgentMessageDeltaNotification
  | ReasoningSummaryTextDeltaNotification
  | ReasoningSummaryPartAddedNotification
  | ReasoningTextDeltaNotification
  | AccountRateLimitsUpdatedNotification
  | ThreadStatusChangedNotification
  | ThreadSettingsUpdatedNotification
  | ServerRequestResolvedNotification
  | ItemGuardianApprovalReviewStartedServerNotification
  | ItemGuardianApprovalReviewCompletedServerNotification
  | GuardianWarningServerNotification
  | WarningNotification
  | ErrorNotification;

export interface ThreadBackgroundTerminalsListResponse {
  data: Array<{ itemId: string; processId: string }>;
  nextCursor: string | null;
}

export const Method = {
  Initialize: 'initialize',
  ModelList: 'model/list',
  McpServerStatusList: 'mcpServerStatus/list',
  McpServerOauthLogin: 'mcpServer/oauth/login',
  SkillsList: 'skills/list',
  ThreadStart: 'thread/start',
  ThreadResume: 'thread/resume',
  ThreadInjectItems: 'thread/inject_items',
  ThreadFork: 'thread/fork',
  ThreadRollback: 'thread/rollback',
  ThreadCompactStart: 'thread/compact/start',
  ThreadTurnsList: 'thread/turns/list',
  ThreadUnsubscribe: 'thread/unsubscribe',
  ThreadBackgroundTerminalsList: 'thread/backgroundTerminals/list',
  ThreadSettingsUpdate: 'thread/settings/update',
  TurnStart: 'turn/start',
  TurnSteer: 'turn/steer',
  TurnInterrupt: 'turn/interrupt',
  AccountRateLimitsRead: 'account/rateLimits/read',
  AccountRateLimitResetCreditConsume: 'account/rateLimitResetCredit/consume',
  ConfigRead: 'config/read',
  EnvironmentAdd: 'environment/add',
  EnvironmentStatus: 'environment/status',
  ExperimentalFeatureList: 'experimentalFeature/list',
  ExperimentalFeatureEnablementSet: 'experimentalFeature/enablement/set',
  MemoryReset: 'memory/reset',
  CommandExecutionRequestApproval: 'item/commandExecution/requestApproval',
  FileChangeRequestApproval: 'item/fileChange/requestApproval',
  McpServerElicitationRequest: 'mcpServer/elicitation/request',
  PermissionsRequestApproval: 'item/permissions/requestApproval',
  ToolRequestUserInput: 'item/tool/requestUserInput',
  DynamicToolCall: 'item/tool/call',
  ItemGuardianApprovalReviewStarted: 'item/autoApprovalReview/started',
  ItemGuardianApprovalReviewCompleted: 'item/autoApprovalReview/completed',
  GuardianWarning: 'guardianWarning',
} as const;

export type {
  AccountRateLimitsResponse,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
};
