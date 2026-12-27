import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export interface QueuedContentRevision {
  item: AgentInputQueuedMessage;
  text: string;
  persistedContent: string;
  files: string;
}

const encodeFiles = (item: AgentInputQueuedMessage) => JSON.stringify(item.files ?? []);

export function captureQueuedContent(item: AgentInputQueuedMessage): QueuedContentRevision {
  return { item, text: item.text, persistedContent: item.persistedContent, files: encodeFiles(item) };
}

export function isSameQueuedContent(revision: QueuedContentRevision, current: AgentInputQueuedMessage): boolean {
  return revision.item === current || (revision.text === current.text
    && revision.persistedContent === current.persistedContent && revision.files === encodeFiles(current));
}
