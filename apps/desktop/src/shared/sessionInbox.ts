import { isAutomaticInputOriginKind } from './agentInputQueue.js';
import { isTeammateOwnInboxTask } from '@cindy/maker-shared/live-task-priority';

type SessionInboxCandidate = {
  source?: unknown;
  companion?: { role?: unknown } | null;
  projectDir?: string | null;
  workingDir?: string | null;
  lastUserMessageOrigin?: unknown;
};

export function isManualSchedulerContinuation(session: SessionInboxCandidate): boolean {
  return session.source === 'scheduler'
    && typeof session.lastUserMessageOrigin === 'string'
    && !isAutomaticInputOriginKind(session.lastUserMessageOrigin);
}

export function isTeammateInboxTask(session: SessionInboxCandidate): boolean {
  return isTeammateOwnInboxTask(session) && !isManualSchedulerContinuation(session);
}
