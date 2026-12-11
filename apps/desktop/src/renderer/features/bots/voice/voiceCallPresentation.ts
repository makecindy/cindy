import { hasVoiceCallContent, readVoiceCallRecord } from '@cindy/maker-shared/voice-call-record';
import type { ChatMessage } from '@/lib/makerChatStore';

export { hasVoiceCallContent } from '@cindy/maker-shared/voice-call-record';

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
  return messages.filter((message) => isVisibleVoiceCallMessage(message, activeCallId));
}
