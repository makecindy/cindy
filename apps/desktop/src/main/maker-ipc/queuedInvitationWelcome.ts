import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';

function isQueuedInvitationWelcome(item: Pick<AgentInputQueuedMessage, 'text' | 'toolsDisabled'>): boolean {
  return item.toolsDisabled === true && item.text.startsWith(UI_ACTION_TRIGGER_PREFIX);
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
