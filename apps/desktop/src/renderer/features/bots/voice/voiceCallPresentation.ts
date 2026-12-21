import { hasVoiceCallContent, readVoiceCallRecord } from '@cindy/maker-shared/voice-call-record';
import type { ChatMessage } from '@/lib/makerChatStore';
import { getSingleIndexReplacementRoot } from '@/lib/streamingArrayLineage';

export { hasVoiceCallContent } from '@cindy/maker-shared/voice-call-record';

const arraysWithoutVoiceCall = new WeakSet<readonly ChatMessage[]>();

export function isVisibleVoiceCallMessage(
  message: Pick<ChatMessage, 'systemCardType' | 'systemCardData'>,
  activeCallId: string | null = null,
): boolean {
  if (message.systemCardType !== 'voice-call') return true;
  const record = readVoiceCallRecord(message.systemCardData?.record);
  return !record || (record.callId !== activeCallId && hasVoiceCallContent(record));
}

export function visibleVoiceCallMessages(
  messages: ChatMessage[],
  activeCallId: string | null,
): ChatMessage[] {
  if (messages.length === 0 || arraysWithoutVoiceCall.has(messages)) return messages;
  const lineage = getSingleIndexReplacementRoot(messages);
  if (
    lineage &&
    arraysWithoutVoiceCall.has(lineage.root) &&
    messages[lineage.index].systemCardType !== 'voice-call'
  ) {
    arraysWithoutVoiceCall.add(messages);
    return messages;
  }
  let hasVoiceCall = false;
  let filtered: ChatMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.systemCardType === 'voice-call') {
      hasVoiceCall = true;
      if (!isVisibleVoiceCallMessage(message, activeCallId)) {
        if (!filtered) filtered = messages.slice(0, i);
        continue;
      }
    }
    if (filtered) filtered.push(message);
  }
  if (!hasVoiceCall) {
    arraysWithoutVoiceCall.add(messages);
    if (lineage && lineage.root[lineage.index]?.systemCardType !== 'voice-call') {
      arraysWithoutVoiceCall.add(lineage.root);
    }
  }
  return filtered ?? messages;
}
