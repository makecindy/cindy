export const SUBAGENT_PROVIDERS = ['claude-code', 'codex', 'pi', 'acp'] as const;
export type SubagentProvider = (typeof SUBAGENT_PROVIDERS)[number];

export type SubagentRunStatus = 'running' | 'completed' | 'failed' | 'stopped';

export type SubagentActivityKind =
  | 'started'
  | 'progress'
  | 'message'
  | 'question'
  | 'decision'
  | 'resumed'
  | 'steered'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface SubagentActivityEntry {
  sequence: number;
  kind: SubagentActivityKind;
  status: SubagentRunStatus;
  summary?: string;
  lastToolName?: string;
  occurredAt: number;
}

export interface SubagentCapabilities {
  reportedActivity?: import('./agentTask.js').ReportedSubagentActivity;
  viewActivity: boolean;
  viewReturnedResult: boolean;
  viewFullTranscript: boolean;
  resume: boolean;
  steer: boolean;
  stop: boolean;
  parentContext: 'unknown' | 'none' | 'snapshot' | 'live';
}

export interface SubagentRunUsage {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  costUsd?: number;
}

export interface SubagentChildRun {
  id: string;
  identityAliases?: string[];
  role: string;
  title?: string;
  task?: string;
  status: SubagentRunStatus | 'queued' | 'unknown';
  model?: string;
  reasoningEffort?: string;
  observedThinking?: string | null;
  usage?: SubagentRunUsage;
  awaitingApproval?: boolean;
  output?: string;
  outputTruncated?: boolean;
  resultReady?: boolean;
  error?: string;
}

export interface SubagentRun {
  id: string;
  parentSessionId: string;
  provider: SubagentProvider;
  logicalAgentId: string;
  parentToolUseId?: string;
  identityAliases: string[];
  providerRunIds: string[];
  status: SubagentRunStatus;
  title?: string;
  description?: string;
  summary?: string;
  model?: string;
  reasoningEffort?: string;
  observedThinking?: string | null;
  usage?: SubagentRunUsage;
  capabilities: SubagentCapabilities;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

export type SubagentTranscriptRole = 'parent' | 'subagent' | 'peer' | 'tool' | 'system';

export type SubagentToolPhase = 'start' | 'end';

export type SubagentControlAction = 'steer' | 'follow_up' | 'resume' | 'stop';

export interface SubagentTranscriptEntry {
  id: string;
  sequence: number;
  role: SubagentTranscriptRole;
  content: string;
  occurredAt: number;
  toolName?: string;
  childId?: string;
  childTitle?: string;
  toolCallId?: string;
  toolPhase?: SubagentToolPhase;
  toolInputJson?: string;
  mcpInvocationId?: string;
  isError?: boolean;
  controlAction?: SubagentControlAction;
  systemEvent?: { kind: string; params?: Record<string, string> };
}

export interface SubagentRunDetail extends SubagentRun {
  transcriptRevision?: string;
  activity: SubagentActivityEntry[];
  children?: SubagentChildRun[];
  returnedResult?: string;
  returnedResultTruncated?: boolean;
}

export interface SubagentRunDetailRequest {
  sessionId: string;
  provider: SubagentProvider;
  runIdOrAlias: string;
}

export interface SubagentTranscriptPageRequest {
  sessionId: string;
  provider: SubagentProvider;
  runIdOrAlias: string;
  cursor?: string;
  limit?: number;
}

export interface SubagentTranscriptPageResponse {
  supported: boolean;
  entries: SubagentTranscriptEntry[];
  nextCursor?: string;
  tailCursor?: string;
}

export interface SubagentRunsListRequest {
  sessionId: string;
  cursor?: string;
  limit?: number;
}

export interface SubagentRunsListResponse {
  supported: boolean;
  runs: SubagentRun[];
  nextCursor?: string;
  changePush?: boolean;
}

export interface SubagentRunDetailResponse {
  supported: boolean;
  run: SubagentRunDetail | null;
}

export interface SubagentRunsChangedPayload {
  sessionId: string;
  runId: string | null;
  created: boolean;
  firstForSession: boolean;
}

export const SUBAGENT_RUNS_CHANGED_CHANNEL = 'local-db:subagent-runs:changed';

export const SUBAGENT_PR1_CAPABILITIES: Readonly<SubagentCapabilities> =
  Object.freeze({
    viewActivity: true,
    viewReturnedResult: true,
    viewFullTranscript: false,
    resume: false,
    steer: false,
    stop: false,
    parentContext: 'unknown',
  });

export const PI_DURABLE_SUBAGENT_CAPABILITIES: Readonly<SubagentCapabilities> =
  Object.freeze({
    viewActivity: true,
    viewReturnedResult: true,
    viewFullTranscript: true,
    resume: true,
    steer: true,
    stop: true,
    parentContext: 'unknown',
  });
