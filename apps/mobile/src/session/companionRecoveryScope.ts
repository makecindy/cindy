import type { ComposerDocument } from './composerDocument';
import { isCompanionHomeRejectedInput, type DurableOutboxRecord } from './durableOutbox';

export function isCompanionRecoveryRecord(record: DurableOutboxRecord, accountKey: string, sessionId: string, botId: string): boolean {
  return record.accountId === accountKey && record.item.sessionId === sessionId && record.resourceRef?.id === botId
    && isCompanionHomeRejectedInput(record);
}

export function isRecoverableCompanionText(document: ComposerDocument, text: string): boolean {
  return isUnadornedText(text) && document.nodes.every(node => node.type === 'text' && !node.slashCommand)
    && document.nodes.map(node => node.type === 'text' ? node.text : '').join('') === text;
}

function isUnadornedText(text: string): boolean {
  return typeof text === 'string' && Boolean(text.trim()) && !/[/\\@]|^\s*!|\b(?:file|device|cindy|ssh|oss):/imu.test(text);
}

export function companionRecoveryText(record: DurableOutboxRecord): string {
  const { item } = record;
  return record.companionPlainText && isUnadornedText(item.text) && !item.quotesEncoded && !item.replyQuote
    && !item.sessionRefs?.length && item.agentReferences?.length === 0 && item.slashCommandRanges?.length === 0
    ? item.text : '';
}
