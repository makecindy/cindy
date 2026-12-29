import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export const SHARED_TASK_REPLAY_AUTHOR = Symbol('shared task replay author');

export function readSharedTaskReplayAuthor(options: unknown): AgentInputQueuedMessage['sharedTaskAuthor'] | undefined {
  if (!options || typeof options !== 'object') return undefined;
  const author = Reflect.get(options, SHARED_TASK_REPLAY_AUTHOR);
  return author && typeof author === 'object' ? author as AgentInputQueuedMessage['sharedTaskAuthor'] : undefined;
}
