import type { ControlResult } from '../types.js';

export type HistoryAgentKind = 'cc' | 'codex' | 'pi' | 'acp';
export type HistoryOrder = 'asc' | 'desc';

export type HistoryReadErrorCode =
  | 'INVALID_ARGS'
  | 'NOT_FOUND'
  | 'REMOTE_UNSUPPORTED_QUERY'
  | 'REMOTE_SEPARATE_READ_REQUIRED'
  | 'REMOTE_DEVICE_OFFLINE'
  | 'REMOTE_LINK_REQUIRED'
  | 'DEVICE_LINK_NOT_READY'
  | 'REMOTE_DISABLED'
  | 'REMOTE_ACCESS_REVOKED'
  | 'REMOTE_UNSUPPORTED'
  | 'REMOTE_TIMEOUT'
  | 'REMOTE_PAYLOAD_TOO_LARGE';

export type HistoryRole =
  | 'user'
  | 'assistant'
  | 'tool_use'
  | 'tool_result'
  | 'ask_user'
  | 'plan_review'
  | 'thinking'
  | 'error';

export interface HistoryCursor {
  createdAt: number;
  id: string;
  rowid?: number;
}

export interface HistoryPage<T> {
  items: T[];
  nextCursor: HistoryCursor | null;
  hasMore: boolean;
}

export interface HistoryWorkdir {
  workingDir: string;
  sessionCount: number;
  firstSessionAt: number;
  lastSessionAt: number;
  agentKinds: string[];
}

export interface HistoryCompanion {
  taskProjectDir?: string;
  id: string;
  role: string;
  channel?: string;
}

export interface HistorySession {
  pinnedAt?: number | null;
  id: string;
  title: string;
  workingDir: string | null;
  agentKind: string;
  workspaceKind: string;
  model: string;
  status: string;
  source: string;
  orcaRole: string | null;
  orcaRemoteLead?: {
    leadDeviceId: string;
    leadDeviceName: string;
    leadSessionId: string;
    leadTitle: string;
    workerLabel: string;
    releasedAt?: number;
  };
  parentSessionId: string | null;
  createdAt: number;
  updatedAt: number;
  userSendAt: number | null;
  hiddenAt?: number | null;
  messageCount: number;
  lastActivityAt?: number;
  companion?: HistoryCompanion | null;
}

export interface HistoryMessage {
  id: string;
  clientId?: string;
  sessionId: string;
  sessionWorkingDir: string | null;
  sessionAgentKind: string;
  sessionTitle: string;
  role: string;
  content: unknown;
  toolUseId: string | null;
  agentMeta: unknown;
  createdAt: number;
  rewindAt: number | null;
}

export interface ListWorkdirsArgs {
  sessionIds: string[] | null;
  limit: number;
  cursor: HistoryCursor | null;
  order: HistoryOrder;
}

export interface ListSessionsArgs {
  teammateId?: string;
  source?: string;
  timeField?: 'created' | 'activity';
  sessionIds: string[] | null;
  workdir: string | null;
  fromMs: number | null;
  toMs: number | null;
  agentKind: HistoryAgentKind | null;
  includeDeleted: boolean;
  limit: number;
  cursor: HistoryCursor | null;
  order: HistoryOrder;
}

export interface GetMessagesArgs {
  sessionIds: string[] | null;
  workdir: string | null;
  fromMs: number | null;
  toMs: number | null;
  agentKind: HistoryAgentKind | null;
  roles: HistoryRole[] | null;
  rolesDefaulted?: boolean;
  includeRewound: boolean;
  limit: number;
  cursor: HistoryCursor | null;
  order: HistoryOrder;
  callerSessionId?: string;
  callerMemoryScopeKey?: string;
  requestedSessionIds?: string[] | null;
  scopeUnrestricted?: boolean;
}

export interface CompanionCloudHistoryFailure {
  teammateId: string;
  teammateName: string;
  code: string;
}

export interface SearchChatHistoryArgs {
  teammateId?: string;
  source?: string;
  query: string;
  sessionIds: string[] | null;
  workdir: string | null;
  fromMs: number | null;
  toMs: number | null;
  agentKind: HistoryAgentKind | null;
  roles: HistoryRole[] | null;
  contextRadius: number;
  limit: number;
  offset: number;
}

export interface SearchChatHistoryContextMessage {
  id: string;
  sessionId: string;
  role: string;
  content: unknown;
  toolUseId: string | null;
  agentMeta: unknown;
  createdAt: number;
  rewindAt: number | null;
  isHit: boolean;
}

export interface SearchChatHistoryHit {
  messageId: string;
  sessionId: string;
  role: string;
  createdAt: number;
  snippet: string | null;
  score: number;
  ftsRank: number | null;
  vectorRank: number | null;
  vectorDistance: number | null;
  context: SearchChatHistoryContextMessage[];
}

export interface SearchChatHistorySessionMeta {
  source?: string;
  companion?: HistoryCompanion | null;
  workingDir: string | null;
  agentKind: string;
  title: string;
}

export interface SearchChatHistoryResult {
  hits: SearchChatHistoryHit[];
  candidateMessageIds?: string[];
  sessions: Record<string, SearchChatHistorySessionMeta>;
  vectorUsed: boolean;
  vectorSkipReason: string | null;
  nextOffset: number | null;
  hasMore: boolean;
  poolSize: number;
  poolCapped: boolean;
}

export interface XdtHelperHistoryDeps {
  readSharedTaskProgress?: (
    args: { task_link: string; before?: string },
    caller: import('../types.js').LiziMcpSessionContext | undefined,
  ) => Promise<ControlResult<{
    title: string;
    inTurn: boolean;
    observedAt: string;
    events: { role: string; text?: string; createdAt?: string; truncated?: boolean }[];
    nextBefore: string | null;
  }, string>>;
  readSessionAttachment?: (args: import('./read_session_attachment.js').ReadSessionAttachmentArgs,
    context?: import('../types.js').LiziMcpSessionContext) => Promise<ControlResult<Record<string, unknown>, string>>;
  listTeammates?: (args: { teammateId?: string; limit: number; cursor: HistoryCursor | null },
    callerSessionId?: string) => Promise<ControlResult<{ page: HistoryPage<Record<string, unknown>> }>>;
  sessionUrl?: (sessionId: string) => string;
  remote?: import('./_history_devices.js').HistoryRemoteDeps;
  resolveSessionScope?: (args: {
    callerSessionId?: string;
    callerMemoryScopeKey?: string;
  }) => Promise<ControlResult<{ sessionIds: string[] | null }>>;
  listWorkdirs: (args: ListWorkdirsArgs) => Promise<ControlResult<{ page: HistoryPage<HistoryWorkdir> }>>;
  listSessions: (args: ListSessionsArgs) => Promise<ControlResult<{ page: HistoryPage<HistorySession> }>>;
  listTasks?: (args: import('./list_tasks.js').ListTasksArgs) => Promise<
    ControlResult<{ result: import('./list_tasks.js').HistoryTaskListResult }, string>
  >;
  resolveCallerTaskOwner?: (args: {
    callerSessionId?: string;
    teammateId?: string;
  }) => Promise<ControlResult<import('./list_tasks.js').HistoryTaskCallerOwner, string>>;
  getMessages: (
    args: GetMessagesArgs,
  ) => Promise<ControlResult<{
    page: HistoryPage<HistoryMessage>;
    cloudIncomplete?: boolean;
    cloudFailed?: CompanionCloudHistoryFailure[];
    unreadRemoteSessions?: Array<{
      sessionId: string;
      deviceId: string;
      errorCode: HistoryReadErrorCode;
      message: string;
    }>;
  }, HistoryReadErrorCode>>;
  searchChatHistory: (
    args: SearchChatHistoryArgs,
  ) => Promise<ControlResult<{ result: SearchChatHistoryResult }>>;
  searchCompanionRooms?: (args: {
    query: string;
    localCandidateIds: readonly string[];
    teammateId?: string;
    callerSessionId: string;
    callerMemoryScopeKey?: string;
    requestedSessionIds?: string[] | null;
    scopedSessionIds?: string[] | null;
    scopeUnrestricted?: boolean;
    roles: Array<'user' | 'assistant'>;
    fromMs: number | null;
    toMs: number | null;
  }) => Promise<{
    hits: Array<{ teammateId: string; teammateName: string; sessionId?: string; messageId: string; role: 'user' | 'assistant'; text: string; createdAt: number }>;
    failed: CompanionCloudHistoryFailure[];
    incomplete: boolean;
  } | null>;
  listDispatchedTasks?: (args: {
    callerSessionId: string;
    sessionIds?: string[] | null;
    includeArchived: boolean;
    activeWithinMinutes: number | null;
    cursor?: HistoryCursor | null;
  }) => Promise<
    ControlResult<
      { rows: import('./list_dispatched_tasks.js').DispatchedTaskHostRow[]; total: number; remaining?: number },
      string
    >
  >;
  taskDigest?: (args: {
    sessionId: string;
    callerSessionId?: string;
  }) => Promise<
    ControlResult<
      { digest: import('./get_task_digest.js').TaskDigestWire },
      'NOT_FOUND' | 'REMOTE_UNAVAILABLE' | 'INVALID_ARGS'
    >
  >;
}
