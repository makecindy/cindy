import { hasPendingSessionInterruption, type SessionInterruptionState } from '@cindy/maker-shared/session-activity';
import { DESKTOP_TASK_LIST_SESSION_SOURCES, DESKTOP_VISIBLE_SESSION_SOURCES, type SessionSource } from '../../shared/sessionSource.js';

type InterruptionPresentationState = SessionInterruptionState & { hiddenAt?: string | null };

/** One host boot boundary for the pending-alert query and session serialization. */
let bootAtMs = Date.now();

/**
 * Desktop main's startup auto-continue registry. While a pre-boot interruption is being
 * continued automatically it is presented as "waiting to continue" instead of an error.
 * Node Host and host client mode register none, so their presentation is unchanged.
 */
export interface HostAutoContinuePendingRegistry {
  isPending(sessionId: string, startedAt: number): boolean;
  /** True when the outgoing patch must also clear the flag. */
  noteTurnEnded(sessionId: string, resolvedThrough?: number): boolean;
  noteVisibilityLost(sessionId: string): boolean;
}

let autoContinueRegistry: HostAutoContinuePendingRegistry | null = null;

export function setHostAutoContinuePendingRegistry(registry: HostAutoContinuePendingRegistry | null): void {
  autoContinueRegistry = registry;
}

export function isHostAutoContinuePending(sessionId: string, startedAt: number): boolean {
  return autoContinueRegistry?.isPending(sessionId, startedAt) === true;
}

export function noteHostAutoContinueSessionPatch(sessionId: string, patch: Record<string, unknown>): boolean {
  if (!autoContinueRegistry) return false;
  if (patch.status === 'deleted') return autoContinueRegistry.noteTurnEnded(sessionId);
  const endedAt = typeof patch.lastTurnEndedAt === 'number' && Number.isFinite(patch.lastTurnEndedAt)
    ? patch.lastTurnEndedAt : 0;
  const clearedAt = typeof patch.clearedAt === 'string' ? Date.parse(patch.clearedAt) || 0 : 0;
  const resolvedThrough = Math.max(endedAt, clearedAt);
  if (resolvedThrough > 0 && autoContinueRegistry.noteTurnEnded(sessionId, resolvedThrough)) return true;
  return (patch.status === 'archived' || typeof patch.hiddenAt === 'string')
    && autoContinueRegistry.noteVisibilityLost(sessionId);
}

export function getSessionInterruptionBootAt(): number {
  return bootAtMs;
}

/**
 * Only the record owner can identify a still-pending interruption from a prior process.
 * With `sessionId`, an interruption being continued automatically reports none (shown as waiting).
 */
export function getHostInterruptedTurnStartedAt(
  source: SessionSource | null,
  session: InterruptionPresentationState,
  sessionId?: string,
): number | null {
  const started = readBootInterruption(source, session);
  return started !== null && sessionId !== undefined && isAutoContinuePresentationRow(source, session)
    && isHostAutoContinuePending(sessionId, started) ? null : started;
}

/** True when this session's pre-boot interruption is being continued automatically. */
export function getHostAutoContinuePending(
  source: SessionSource | null,
  session: InterruptionPresentationState,
  sessionId: string,
): boolean {
  const started = readHostAutoContinueInterruption(source, session);
  return started !== null && isHostAutoContinuePending(sessionId, started);
}

export function readHostAutoContinueInterruption(source: unknown, session: InterruptionPresentationState): number | null {
  return isAutoContinuePresentationRow(source, session) ? readBootInterruption(source, session) : null;
}

function isAutoContinuePresentationRow(source: unknown, session: InterruptionPresentationState): boolean {
  return session.hiddenAt == null && DESKTOP_TASK_LIST_SESSION_SOURCES.some((candidate) => candidate === source);
}

function readBootInterruption(source: unknown, session: SessionInterruptionState): number | null {
  const started = session.activeTurnStartedAt;
  if (started == null || started >= bootAtMs || !DESKTOP_VISIBLE_SESSION_SOURCES.some((candidate) => candidate === source)) return null;
  return hasPendingSessionInterruption({ ...session, interruptedTurnStartedAt: started }) ? started : null;
}

/** Test-only: keep query and serialized interruption evidence on the same clock. */
export function setSessionInterruptionBootAtForTests(value: number): void {
  bootAtMs = value;
}
