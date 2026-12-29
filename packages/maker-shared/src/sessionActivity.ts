import type { WorkingPhase } from './workingStatus.js';

export const SESSION_ERROR_ATTENTION_TTL_MS = 4 * 60 * 60 * 1_000;

export interface SessionErrorAttentionDeadline {
  occurredAtMs?: number;
  turnStartedAtMs?: number;
  lastLegacyReceiptAtMs?: number;
  expiresAtMs: number;
}

function positiveTimeMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resolveSessionErrorAttentionDeadline(
  evidence: { occurredAtMs?: unknown; turnStartedAtMs?: unknown },
  previous?: SessionErrorAttentionDeadline,
  nowMs = Date.now(),
): SessionErrorAttentionDeadline {
  const occurredAtMs = positiveTimeMs(evidence.occurredAtMs);
  const turnStartedAtMs = positiveTimeMs(evidence.turnStartedAtMs);
  const newTurn = turnStartedAtMs !== undefined && previous !== undefined
    && turnStartedAtMs > (previous.turnStartedAtMs ?? previous.expiresAtMs - SESSION_ERROR_ATTENTION_TTL_MS);
  if (previous && (occurredAtMs === undefined ? !newTurn : occurredAtMs === previous.occurredAtMs)) {
    const knownTurn = previous.turnStartedAtMs ?? turnStartedAtMs;
    const lastLegacyReceiptAtMs = previous.occurredAtMs === undefined ? nowMs : undefined;
    if (knownTurn === previous.turnStartedAtMs && lastLegacyReceiptAtMs === previous.lastLegacyReceiptAtMs) return previous;
    return { ...previous, turnStartedAtMs: knownTurn, lastLegacyReceiptAtMs };
  }
  return {
    occurredAtMs,
    turnStartedAtMs,
    lastLegacyReceiptAtMs: occurredAtMs === undefined ? nowMs : undefined,
    expiresAtMs: Math.min(occurredAtMs ?? nowMs, nowMs) + SESSION_ERROR_ATTENTION_TTL_MS,
  };
}

export function reconcileLegacySessionErrorDeadline(
  previous: SessionErrorAttentionDeadline | undefined,
  session: SessionInterruptionState,
): SessionErrorAttentionDeadline | undefined {
  const latestReceipt = previous?.lastLegacyReceiptAtMs;
  const startedAt = positiveTimeMs(session.activeTurnStartedAt);
  const endedAt = positiveTimeMs(session.lastTurnEndedAt);
  if (!previous || latestReceipt === undefined || startedAt === undefined || endedAt === undefined
    || endedAt < startedAt || endedAt > latestReceipt
    || startedAt <= (previous.turnStartedAtMs ?? previous.expiresAtMs - SESSION_ERROR_ATTENTION_TTL_MS)) return previous;
  return resolveSessionErrorAttentionDeadline({ turnStartedAtMs: startedAt }, previous, latestReceipt);
}

export function sessionErrorAttentionCutoffMs(nowMs: number = Date.now()): number {
  return nowMs - SESSION_ERROR_ATTENTION_TTL_MS;
}

export function isSessionErrorAttentionExpired(
  occurredAtMs: number | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (typeof occurredAtMs !== 'number' || !Number.isFinite(occurredAtMs)) return false;
  return nowMs - occurredAtMs >= SESSION_ERROR_ATTENTION_TTL_MS;
}

export function getSessionListActivityAt<Value>(session: {
  lastActivityAt?: Value | null;
  userSendAt?: Value | null;
  updatedAt: Value;
}): Value {
  return session.lastActivityAt ?? session.userSendAt ?? session.updatedAt;
}

export function getSessionInboxActivityAt<Value>(session: {
  lastActivityAt?: Value | null;
  userSendAt?: Value | null;
  createdAt?: Value | null;
  updatedAt: Value;
}): Value {
  if (session.lastActivityAt === undefined) return getSessionListActivityAt(session);
  return session.lastActivityAt ?? session.userSendAt ?? session.createdAt ?? session.updatedAt;
}

export function getSessionArchivedActivityAt<Value>(session: {
  archivedAt?: Value | null;
  lastActivityAt?: Value | null;
  userSendAt?: Value | null;
  updatedAt: Value;
}): Value {
  return session.archivedAt ?? getSessionListActivityAt(session);
}

type OpenValue<Known extends string> = Known | (string & Record<never, never>);

export type SessionRightStatus = 'error' | 'awaiting' | 'running' | 'done' | 'time';

export function resolveSessionRightStatus(
  activity: Pick<SessionActivitySnapshot, 'phase' | 'attention'>,
): SessionRightStatus {
  if (activity.phase === 'error' && activity.attention) return 'error';
  if (activity.phase === 'needs-interaction') return 'awaiting';
  if (activity.phase === 'running') return 'running';
  if (activity.phase === 'completed' && activity.attention) return 'done';
  return 'time';
}

export function isSessionRightStatusWaitingOrError(status: SessionRightStatus): boolean {
  return status === 'awaiting' || status === 'error';
}

export type SessionActivityPhase = OpenValue<
  'idle' | 'running' | 'needs-interaction' | 'completed' | 'error'
>;

export type SessionRecordStatus = OpenValue<'active' | 'archived' | 'deleted'>;

export type SessionGracefulStopState = OpenValue<
  'none' | 'waiting-for-safe-point' | 'requesting' | 'requested' | 'unconfirmed'
>;

export type SessionActivitySource = OpenValue<'live' | 'persisted' | 'fallback'>;

export type SessionWorkflowWaitTarget = OpenValue<'user' | 'automation' | 'review' | 'merge'>;

export interface SessionWorkflowState {
  key: string;
  label: string;
  source: 'title';
  waitingOn?: SessionWorkflowWaitTarget;
}

export interface SessionActivitySnapshot {
  sessionId: string;
  phase: SessionActivityPhase;
  currentTurnActive?: boolean;
  turnInboxPolicy?: 'silent' | 'notify';
  inflightSilenced?: boolean;
  workingPhase?: WorkingPhase;
  recordStatus?: SessionRecordStatus;
  startedAtMs: number | null;
  lastActivityAtMs: number | null;
  currentActionSummary: string | null;
  interactionKind?: string;
  attention: boolean;
  workflow: SessionWorkflowState | null;
  turnGeneration: number | null;
  gracefulStopState: SessionGracefulStopState;
  source: SessionActivitySource;
}

export interface SessionActivityTransition {
  sessionId: string;
  previous: SessionActivitySnapshot | null;
  current: SessionActivitySnapshot | null;
  changedAtMs: number;
}

export interface SessionActivityProjectionInput {
  interruption?: SessionInterruptionState;
  sessionId: string;
  recordStatus?: SessionRecordStatus;
  title?: string | null;
  source?: SessionActivitySource;
  livePhase?: SessionActivityPhase | null;
  running?: boolean;
  waitingForUser?: boolean;
  terminal?: 'completed' | 'error' | null;
  startedAtMs?: number | null;
  lastActivityAtMs?: number | null;
  currentActionSummary?: string | null;
  interactionKind?: string;
  attention?: boolean;
  turnGeneration?: number | null;
  gracefulStopState?: SessionGracefulStopState;
}

export interface SessionInterruptionState {
  interruptedTurnStartedAt?: number | null;
  interruptedAwaitingAnswerAt?: number | null;
  activeTurnStartedAt?: number | null;
  lastTurnEndedAt?: number | null;
  clearedAt?: string | null;
  status?: string;
}

export function hasPendingSessionInterruption(
  session: SessionInterruptionState | undefined,
): boolean {
  const started = session?.interruptedTurnStartedAt;
  if (!session || typeof started !== 'number' || !Number.isFinite(started) || started <= 0)
    return false;
  return (
    session.status === 'active' &&
    session.activeTurnStartedAt === started &&
    started > (session.lastTurnEndedAt ?? 0) &&
    started > (session.clearedAt ? Date.parse(session.clearedAt) : 0)
  );
}

export function pendingSessionInterruptionKind(
  session: SessionInterruptionState | undefined,
): 'awaiting-answer' | 'interrupted' | null {
  if (!session || !hasPendingSessionInterruption(session)) return null;
  return session.interruptedAwaitingAnswerAt === session.interruptedTurnStartedAt ? 'awaiting-answer' : 'interrupted';
}

const WORKFLOW_RULES: readonly {
  key: string;
  waitingOn?: SessionWorkflowWaitTarget;
  matches: (label: string) => boolean;
}[] = [
  { key: 'awaiting-user-decision', waitingOn: 'user', matches: (label) => /等拍板/u.test(label) },
  { key: 'awaiting-acceptance', waitingOn: 'user', matches: (label) => /待验收/u.test(label) },
  { key: 'awaiting-bot', waitingOn: 'automation', matches: (label) => /待\s*bot/iu.test(label) },
  { key: 'awaiting-review', waitingOn: 'review', matches: (label) => /待人审|待审核/u.test(label) },
  { key: 'awaiting-merge', waitingOn: 'merge', matches: (label) => /待合并/u.test(label) },
  { key: 'draft', matches: (label) => /draft/iu.test(label) },
  { key: 'in-progress', matches: (label) => /修\s*review|修复|处理中/u.test(label) },
  { key: 'completed', matches: (label) => /已合并|已关闭|已完成/u.test(label) },
];

function workflowSuffix(title: string): string | null {
  const separatorIndex = title.lastIndexOf('·');
  if (separatorIndex < 0) return null;
  const suffix = title.slice(separatorIndex + 1).trim();
  return suffix || null;
}

function openWorkflowKey(label: string): string {
  const normalized = label
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, '-');
  return `title:${normalized || 'unknown'}`;
}

export function sessionWorkflowFromTitle(title: string | null | undefined): SessionWorkflowState | null {
  if (!title) return null;
  const label = workflowSuffix(title);
  if (!label) return null;
  const rule = WORKFLOW_RULES.find((candidate) => candidate.matches(label));
  return {
    key: rule?.key ?? openWorkflowKey(label),
    label,
    source: 'title',
    ...(rule?.waitingOn ? { waitingOn: rule.waitingOn } : {}),
  };
}

function resolvePhase(input: SessionActivityProjectionInput): SessionActivityPhase {
  if (input.terminal === 'error' || input.livePhase === 'error') return 'error';
  if (input.waitingForUser === true || input.livePhase === 'needs-interaction') {
    return 'needs-interaction';
  }
  if (input.running === true || input.livePhase === 'running') return 'running';
  if (input.terminal === 'completed' || input.livePhase === 'completed') return 'completed';
  if (input.livePhase && input.livePhase !== 'idle') return input.livePhase;
  return 'idle';
}

export function projectSessionActivity(
  input: SessionActivityProjectionInput,
): SessionActivitySnapshot {
  const interruption = pendingSessionInterruptionKind(input.interruption);
  const activity = interruption === 'awaiting-answer' ? { ...input, waitingForUser: true } : input;
  return {
    sessionId: input.sessionId,
    phase: interruption === 'interrupted' ? 'error' : resolvePhase(activity),
    currentTurnActive: input.running === true || input.livePhase === 'running',
    ...(input.recordStatus ? { recordStatus: input.recordStatus } : {}),
    startedAtMs: input.startedAtMs ?? null,
    lastActivityAtMs: input.lastActivityAtMs ?? null,
    currentActionSummary: input.currentActionSummary?.trim() || null,
    ...(input.interactionKind ? { interactionKind: input.interactionKind } : {}),
    attention: interruption !== null || input.attention === true,
    workflow: sessionWorkflowFromTitle(input.title),
    turnGeneration: input.turnGeneration ?? null,
    gracefulStopState: input.gracefulStopState ?? 'none',
    source: input.source ?? 'fallback',
  };
}

export function isSessionActivityRunning(activity: Pick<SessionActivitySnapshot, 'phase'>): boolean {
  return activity.phase === 'running';
}

export function isSessionActivityWaitingForUser(
  activity: Pick<SessionActivitySnapshot, 'phase'>,
): boolean {
  return activity.phase === 'needs-interaction';
}

export function resolveCollapsedGroupRightStatus({
  collapsed,
  latestKind,
  tone,
}: {
  collapsed: boolean;
  latestKind: SessionRightStatus;
  tone: 'error' | 'done' | null;
}): SessionRightStatus {
  if (!collapsed) return latestKind;
  if (tone === 'error') return 'error';
  if (tone === 'done' && latestKind === 'time') return 'done';
  return latestKind;
}
