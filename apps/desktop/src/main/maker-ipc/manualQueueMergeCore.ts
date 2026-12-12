import { HOST_ONLY_AGENT_PREFIX, type AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { canManuallyMergePair } from '../../shared/manualQueueMerge.js';
import { sameQueueBatchDispatchOptions } from './queuedTurnBatch.js';
import { queuedAppMessageGuard } from '../mcp-apps/message.js';
import { LOCAL_TASK_ACTION_INPUT_AUTH, TASK_ACTION_INPUT_GUARD } from './taskActionAuthorization.js';

export function mergeManualQueueContent(items: readonly AgentInputQueuedMessage[]): AgentInputQueuedMessage | null {
  const first = items[0];
  if (!first || items.some(item => !canManuallyMergePair(first, item) || !sameQueueBatchDispatchOptions(first, item) ||
    Boolean(first.chatMessage.quotesEncoded) !== Boolean(item.chatMessage.quotesEncoded) ||
    Boolean(first.voiceDictation) !== Boolean(item.voiceDictation) || item[HOST_ONLY_AGENT_PREFIX] || queuedAppMessageGuard(item) || Object.hasOwn(item, TASK_ACTION_INPUT_GUARD) ||
    Object.hasOwn(item, LOCAL_TASK_ACTION_INPUT_AUTH) || item.feishuCardReply || item.waitingForRemoteAccount ||
    item.supersedesUserClientId || item.bypassGhostHooks || item.expiresAtMs !== undefined || item.sessionRefs?.length ||
    item.agentReferences?.length || item.contextFiles?.length || item.trustedSessionReferenceContexts?.length ||
    item.chatMessage.pastedTextRanges?.length || item.chatMessage.slashCommandRanges?.length)) return null;

  const files = items.flatMap(item => item.files ?? []);
  const images = items.flatMap(item => item.chatMessage.images ?? []);
  const displayedFiles = items.flatMap(item => item.chatMessage.files ?? []);
  const parts: string[] = [];
  const sections: NonNullable<AgentInputQueuedMessage['manualMergeSections']> = [];
  let offset = 0;
  for (const item of items) {
    const part = item.text;
    parts.push(part);
    if (item.manualMergeSections?.length) {
      for (const section of item.manualMergeSections) sections.push({ ...section, end: offset + section.end });
    } else {
      sections.push({ end: offset + part.length, fileCount: item.files?.length ?? 0 });
    }
    offset += part.length + 2;
  }
  const text = parts.join('\n\n');
  const quotesEncoded = items.some(item => item.chatMessage.quotesEncoded);
  const content = { text, images, files: displayedFiles, ...(quotesEncoded && { quotesEncoded }) };
  const chatMessage = { ...first.chatMessage, content: text, images, files: displayedFiles, quotesEncoded, retryFiles: files };
  return {
    ...first,
    manualMergeSections: sections,
    text,
    autoReviewUserText: items.every(item => typeof item.autoReviewUserText === 'string')
      ? items.map(item => item.autoReviewUserText).join('\n\n') : undefined,
    files,
    mentions: items.flatMap(item => item.mentions ?? []),
    persistedContent: JSON.stringify(content),
    chatMessage,
  };
}
