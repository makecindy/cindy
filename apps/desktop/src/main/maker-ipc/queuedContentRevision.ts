import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export type QueuedContentRevision = Readonly<{ item: AgentInputQueuedMessage; content: string }>;

function encodeContent(item: AgentInputQueuedMessage): string {
  return JSON.stringify([
    item.text, item.persistedContent, item.files ?? [], item.mentions ?? [], item.agentReferences ?? [],
    item.sessionRefs ?? [], item.sessionRefDevices ?? {},
  ]);
}

export function captureQueuedContent(item: AgentInputQueuedMessage): QueuedContentRevision {
  return { item, content: encodeContent(item) };
}

export function isSameQueuedContent(revision: QueuedContentRevision, current: AgentInputQueuedMessage): boolean {
  return revision.item === current || revision.content === encodeContent(current);
}
