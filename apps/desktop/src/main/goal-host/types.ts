import type { SleepWorkGate } from '../sleepAware.js';
import type {
  AgentEvent,
  EngineKind,
  SendOrigin,
  SessionSendResult,
  SessionStatus,
  UserMessage,
} from '@cindy/maker-core';

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete' | 'budgetLimited' | 'usageLimited';

export const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set<GoalStatus>([
  'complete',
  'budgetLimited',
]);

export interface AccountLimitInfo {
  limited: boolean;
  resetAtMs: number | null;
}

export interface GoalLimits {
  maxTurns: number | null;
  budgetTokens: number | null;
  noProgressLimit: number | null;
}

export interface GoalState {
  sessionId: string;
  objective: string;
  status: GoalStatus;
  budgetTokens: number | null;
  maxTurns: number | null;
  noProgressLimit: number | null;
  turnsUsed: number;
  tokensUsed: number;
  noProgressStreak: number;
  usageResetAt: number | null;
  networkFirstFailedAt: number | null;
  networkOnlineAttempts: number;
  lastReason: string | null;
  agentKind: EngineKind;
  startedAt: number;
  updatedAt: number;
}

export interface SetGoalInput {
  sessionId: string;
  objective: string;
  agentKind?: EngineKind;
  limits?: GoalLimits;
}

export type GoalUpdatePatch = Partial<{
  objective: string;
  maxTurns: number | null;
  budgetTokens: number | null;
  noProgressLimit: number | null;
}>;

export interface GoalStatusPayload {
  sessionId: string;
  status: GoalStatus;
  objective: string;
  turnsUsed: number;
  tokensUsed: number;
  maxTurns: number | null;
  noProgressLimit: number | null;
  budgetTokens: number | null;
  usageResetAt: number | null;
  startedAt: number;
  lastReason: string | null;
  /**
   * 模型吐 waiting 裁决(等会话外事件)进入等待的时刻(unix ms);非等待态为 null。
   * 等待是 active 的子态(不落库,重启后丢失 → 打开会话时由 resume-on-open 唤醒补检)。
   */
  waitingSince: number | null;
}

export interface GoalStatusUpdate {
  sessionId: string;
  goal: GoalStatusPayload | null;
}

export interface GoalCompletionSummary {
  turnsUsed: number;
  tokensUsed: number;
  elapsedMs: number;
  reason: string | null;
}

export interface SessionLike {
  readonly id: string;
  readonly agentKind: EngineKind;
  readonly instanceId?: string;
  send(
    message: UserMessage | string,
    opts?: {
      origin?: SendOrigin;
      planMode?: boolean;
      onAccepted?: () => void | Promise<void>;
      onTurnReserved?: (generation: number) => void;
      onDispatching?: () => void;
      signal?: AbortSignal;
    },
  ): Promise<SessionSendResult>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
  getStatus?(): SessionStatus;
  getTurnGeneration?(): number;
  isTurnRunning(): boolean;
  abort(): Promise<void>;
}

export interface GoalStorageLike {
  get(sessionId: string): Promise<GoalState | null>;
  upsert(state: GoalState): Promise<void>;
  update(sessionId: string, patch: Partial<GoalState>): Promise<GoalState | null>;
  clear(sessionId: string): Promise<void>;
  listActive(): Promise<GoalState[]>;
  listUsageLimited(): Promise<GoalState[]>;
}

export interface GoalTurnReservation {
  readonly session: SessionLike;
  readonly generation: number;
  readonly settled: Promise<void>;
}

export type GoalTurnEventObserver = (event: AgentEvent, phase?: 'segment' | 'settled-segment') => void;

export interface GoalControllerDeps {
  storage: GoalStorageLike;
  commitEdit?: (edit: import('./goalEditCore.js').GoalEdit, assertCurrent: () => void, noteCommitted: () => void) =>
    Promise<import('./goalEditCore.js').CommittedGoalEdit>;
  pendingHandoff?: Pick<ReturnType<typeof import('../maker-ipc/agentHandoffPending').createAgentHandoffPending>, 'peek' | 'consume'>;
  onIntervention?: (listener: (sessionId: string) => void) => () => void;
  withGoalTurn?: (
    sessionId: string,
    signal: AbortSignal,
    dispatch: (
      session: SessionLike, signal: AbortSignal, assertCurrent: () => void,
      noteAccepted: () => void,
      noteReserved: (generation: number, observe: GoalTurnEventObserver) => GoalTurnReservation,
    ) => Promise<SessionSendResult | undefined>,
  ) => Promise<SessionSendResult | undefined>;
  afterTurnPersistence?: (reservation: GoalTurnReservation, finish: () => Promise<void>) => void;
  getSession(sessionId: string): SessionLike | undefined;
  ensureSession(sessionId: string): Promise<SessionLike | undefined>;
  acquirePendingAgentSwitch?: (sessionId: string) => Promise<() => void>;
  recyclePiRuntimeIfResourcesDrifted?: (sessionId: string) => Promise<boolean>;
  isSessionInTurn(sessionId: string): boolean;
  ensureInputReady?: (sessionId: string) => Promise<boolean>;
  isInputBlocked?: (sessionId: string) => boolean;
  sleepGate?: SleepWorkGate;
  isLocalSleepExecution?(sessionId: string): boolean | Promise<boolean>;
  shouldAutoResumeDormantGoal?: (sessionId: string) => boolean | Promise<boolean>;
  stopActiveGoalTurn(sessionId: string): void;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
  emitStatus(update: GoalStatusUpdate): void;
  onGoalStopped?: (sessionId: string, atMs: number) => void;
  onGoalUserDispatched?: (sessionId: string, atMs: number) => void;
  getDefaults(): GoalLimits;
  persistGoalSettingsOverride?: (limits: GoalLimits) => void;
  logger: { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void; error(msg: string, meta?: unknown): void };
  now?: () => number;
  continuationDebounceMs?: number;
  /**
   * waiting(等会话外事件)状态下的安全网重检间隔毫秒(默认 30 分钟)。事件唤醒
   * (intervention / resume / 打开会话)会提前取代它;间隔只兜"事件丢失永不醒"。
   */
  waitingRecheckMs?: number;
  /**
   * 持久化一条 goal 发起的 user 消息(注入 createMessage)。仅**首轮**用它落一条
   * 干净的目标文案,让对话有连贯起点;续轮不落(助手自然接着写,贴近 Codex 体验)。
   * 发给模型的仍是完整 directive(含裁决约定),与落库文案分离(仿 scheduler silent-instruction)。
   */
  persistUserMessage?: (
    sessionId: string,
    content: string,
    opts?: { goalObjective?: { updated: boolean }; createdAt?: number },
  ) => Promise<void>;
  persistGoalCompletion?: (sessionId: string, summary: GoalCompletionSummary) => Promise<void>;
  isSessionShared?: (sessionId: string) => boolean;
  tryModelGroupRecovery?: (
    sessionId: string,
    signals: { message?: string; errorKind?: string; usageLimit?: boolean; reason?: string; errorData?: unknown },
  ) => Promise<boolean>;
  getAccountLimit?: (
    agentKind: EngineKind,
    sessionId: string,
    turnError?: unknown,
  ) => Promise<AccountLimitInfo | null>;
  persistGoalNotice?: (
    sessionId: string,
    kind: 'usage-resumed' | 'capacity-resumed' | 'network-resumed',
  ) => Promise<void>;
  probeConnectivity?: () => Promise<boolean>;
}
