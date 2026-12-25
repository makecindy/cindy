import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';

function isQueuedInvitationWelcome(item: Pick<AgentInputQueuedMessage, 'text' | 'toolsDisabled'>): boolean {
  return item.toolsDisabled === true && item.text.startsWith(UI_ACTION_TRIGGER_PREFIX);
}

export function isUserQueuedInput(item: Pick<AgentInputQueuedMessage, 'clientId' | 'text' | 'toolsDisabled'>): boolean {
  return !isHiddenPendingQueueClientId(item.clientId) && !isQueuedInvitationWelcome(item);
}

export async function hasQueuedCompanionInput(
  queue: Pick<AgentInputCoordinator, 'ensureQueueRestored' | 'getQueueControlSnapshot'>,
  sessionId: string,
): Promise<boolean> {
  await queue.ensureQueueRestored(sessionId);
  return queue.getQueueControlSnapshot(sessionId).pendingQueue.some(isUserQueuedInput);
}

export async function discardQueuedInvitationWelcomes(
  queue: Pick<AgentInputCoordinator, 'ensureQueueRestored' | 'isQueueRestored' | 'getQueueControlSnapshot' | 'remove'>,
  sessionId: string,
): Promise<number | null> {
  await queue.ensureQueueRestored(sessionId).catch(() => undefined);
  if (!queue.isQueueRestored(sessionId)) return null;
  const welcomes = queue.getQueueControlSnapshot(sessionId).pendingQueue.filter(isQueuedInvitationWelcome);
  for (const item of welcomes) queue.remove(sessionId, item.clientId);
  return welcomes.length;
}

export function isCompanionTurnActive(running: boolean, queue: Pick<AgentInputCoordinator, 'getQueueControlSnapshot'>, sessionId: string, takingOver = false): boolean {
  return running || queue.getQueueControlSnapshot(sessionId).pendingQueue.some(item => !takingOver || isUserQueuedInput(item));
}
export async function rebuildCompanionContext(
  sessionId: string, takingOver: boolean | undefined,
  deps: { isRunning(): boolean; queue: Pick<AgentInputCoordinator, 'getQueueControlSnapshot'>; restart(keepWakeups: boolean): Promise<void> },
): Promise<'busy' | 'rebuilt'> {
  if (isCompanionTurnActive(deps.isRunning(), deps.queue, sessionId, takingOver)) return 'busy';
  await deps.restart(takingOver === true);
  return 'rebuilt';
}
