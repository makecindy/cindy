export const PROTOCOL_VERSION = 5 as const;

export const CC_MGR_BUNDLE_VERSION = '0.0.11' as const;

export type RpcId = number;

export interface RpcError {
  code: RpcErrorCode;
  message: string;
  data?: unknown;
}

export type RpcErrorCode =
  | 'INVALID_PROTOCOL_VERSION'
  | 'UNKNOWN_METHOD'
  | 'INVALID_PARAMS'
  | 'NOT_INITIALIZED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ALREADY_EXISTS'
  | 'SESSION_KILL_PENDING'
  | 'SESSION_KILL_TIMEOUT'
  | 'SDK_ERROR'
  | 'INTERNAL';

export interface RpcRequest<P = unknown> {
  type: 'request';
  id: RpcId;
  method: string;
  params: P;
}

export interface RpcResponse<R = unknown> {
  type: 'response';
  id: RpcId;
  result?: R;
  error?: RpcError;
}

export interface RpcNotification<P = unknown> {
  type: 'notification';
  method: string;
  params: P;
}

export type RpcMessage = RpcRequest | RpcResponse | RpcNotification;

export const METHODS = {
  PROTOCOL_HELLO: 'protocol/hello',

  QUERY_START: 'query/start',
  QUERY_SEND: 'query/send',
  QUERY_SET_MODEL: 'query/setModel',
  QUERY_SET_PERMISSION_MODE: 'query/setPermissionMode',
  QUERY_APPLY_FLAG_SETTINGS: 'query/applyFlagSettings',
  QUERY_GET_CONTEXT_USAGE: 'query/getContextUsage',
  QUERY_INTERRUPT: 'query/interrupt',
  QUERY_STOP_TASK: 'query/stopTask',
  QUERY_CLOSE: 'query/close',

  SESSION_ATTACH: 'session/attach',
  SESSION_LIST: 'session/list',
  SESSION_KILL: 'session/kill',
} as const;

export type MethodName = (typeof METHODS)[keyof typeof METHODS];

export const NOTIFICATIONS = {
  QUERY_EVENT: 'query/event',
  SESSION_CLOSED: 'session/closed',
  CLIENT_REPLACED: 'client/replaced',
} as const;

export const SERVER_METHODS = {
  APPROVAL_REQUEST: 'approval/request',
  SUBAGENT_MODEL_ACCESS: 'subagent/model-access',
  OAUTH_REFRESH: 'oauth/refresh',
} as const;

export type ServerMethodName = (typeof SERVER_METHODS)[keyof typeof SERVER_METHODS];

export type NotificationName = (typeof NOTIFICATIONS)[keyof typeof NOTIFICATIONS];

export interface HelloParams {
  protocolVersion: number;
  clientId?: string;
}

export interface HelloResult {
  protocolVersion: number;
  managerVersion?: string;
}

export interface QueryStartParams {
  sessionId: string;
  resumeSdkSessionId?: string;
  cwd: string;
  model: string;
  env: Record<string, string>;
  mcpServers?: Record<string, McpServerStdioConfig | McpServerSseConfig | McpServerHttpConfig>;
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
  systemPrompt?: unknown;
  additionalDirectories?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  tools?: unknown;
  toolGuards?: QueryToolGuard[];
  extraOptions?: Record<string, unknown>;
}

export interface QueryToolGuard {
  toolNamePrefix: string;
  sourceServerId?: string;
  invocation: 'auto' | 'explicit-only' | 'disabled' | 'root-only';
  explicitSelectors?: string[];
  denialMessage?: string;
}

export interface QueryStartResult {
  sessionId: string;
  sdkSessionId?: string;
}

export interface SubagentModelAccessParams {
  sessionId: string;
  model: string;
}

export interface SubagentModelAccessResult {
  status: 'allowed' | 'denied' | 'unknown';
  reason?: string;
}

export interface QuerySendParams {
  sessionId: string;
  message: unknown;
}

export interface QuerySetModelParams {
  sessionId: string;
  model: string;
}

export interface QuerySetPermissionModeParams {
  sessionId: string;
  mode: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
}

export interface QueryApplyFlagSettingsParams {
  sessionId: string;
  settings: Record<string, unknown>;
}

export interface QueryGetContextUsageParams {
  sessionId: string;
}

export interface QueryInterruptParams {
  sessionId: string;
}

export interface QueryStopTaskParams {
  sessionId: string;
  taskId: string;
}

export interface QueryCloseParams {
  sessionId: string;
}

export interface SessionAttachParams {
  sessionId: string;
  sinceSeq?: number;
}

export interface SessionAttachResult {
  sessionId: string;
  currentSeq: number;
  alive: boolean;
  replayLossy: boolean;
}

export interface SessionListParams {
}

export interface SessionListEntry {
  sessionId: string;
  sdkSessionId?: string;
  cwd: string;
  model: string;
  lastSeq: number;
  alive: boolean;
  startedAt: string;
  lastEventAt: string | null;
}

export interface SessionListResult {
  sessions: SessionListEntry[];
}

export interface SessionKillParams {
  sessionId: string;
}

export interface ApprovalRequestParams {
  sessionId: string;
  requestId: string;
  kind: 'permission' | 'ask_user_question' | 'plan_review';
  toolName?: string;
  input?: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
  suggestions?: unknown[];
  metadata?: Record<string, unknown>;
  questions?: unknown[];
  plan?: string;
  planFilePath?: string;
}

export interface OAuthRefreshParams {
  sessionId: string;
}

export interface OAuthRefreshResult {
  token: string | null;
}

export interface ApprovalRequestResult {
  kind: 'permission' | 'ask_user_question' | 'plan_review';
  behavior?: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  permissionUpdates?: unknown[];
  reason?: string;
  answers?: Record<string, string>;
  editedPlan?: string;
  dismissed?: boolean;
}

export interface QueryEventNotification {
  sessionId: string;
  seq: number;
  ts: string;
  message: unknown;
}

export interface SessionClosedNotification {
  sessionId: string;
  reason: 'completed' | 'closed' | 'killed' | 'error';
  detail?: string;
}

export interface ClientReplacedNotification {
  sessionId: string;
  reason: 'another-client-attached';
}

export interface McpServerStdioConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpServerSseConfig {
  type: 'sse';
  url: string;
  headers?: Record<string, string>;
}

export interface McpServerHttpConfig {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

export function isRpcMessage(value: unknown): value is RpcMessage {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.type === 'request') {
    return typeof v.id === 'number' && typeof v.method === 'string';
  }
  if (v.type === 'response') {
    return typeof v.id === 'number';
  }
  if (v.type === 'notification') {
    return typeof v.method === 'string';
  }
  return false;
}

export function isRpcRequest(value: RpcMessage): value is RpcRequest {
  return value.type === 'request';
}

export function isRpcResponse(value: RpcMessage): value is RpcResponse {
  return value.type === 'response';
}

export function isRpcNotification(value: RpcMessage): value is RpcNotification {
  return value.type === 'notification';
}

export function makeRpcError(code: RpcErrorCode, message: string, data?: unknown): RpcError {
  return { code, message, ...(data !== undefined ? { data } : {}) };
}
