import { hasPendingSessionInterruption, type SessionInterruptionState } from '@cindy/maker-shared/session-activity';
import { DESKTOP_TASK_LIST_SESSION_SOURCES, DESKTOP_VISIBLE_SESSION_SOURCES, type SessionSource } from '../../shared/sessionSource.js';

type InterruptionPresentationState = SessionInterruptionState & { hiddenAt?: string | null };

let bootAtMs = Date.now();

export interface HostAutoContinuePendingRegistry {
  isPending(sessionId: string, startedAt: number): boolean;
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

export function getHostInterruptedTurnStartedAt(
  source: SessionSource | null,
  session: InterruptionPresentationState,
  sessionId?: string,
): number | null {
  const started = readBootInterruption(source, session);
  return started !== null && sessionId !== undefined && isAutoContinuePresentationRow(source, session)
    && isHostAutoContinuePending(sessionId, started) ? null : started;
}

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

export function setSessionInterruptionBootAtForTests(value: number): void {
  bootAtMs = value;
}
