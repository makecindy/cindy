import type { AgentEvent } from '../../types/events.js';

export type PiResponsesCompletion = (providerId: string, fingerprint: string) => boolean;
const completions = new WeakMap<AgentEvent, PiResponsesCompletion>();

export function markPiResponsesCompletion(event: AgentEvent, proof: PiResponsesCompletion): void {
  completions.set(event, proof);
}

export function verifyPiResponsesCompletion(event: AgentEvent, providerId: string, fingerprint: string): boolean {
  return completions.get(event)?.(providerId, fingerprint) === true;
}

export function completedPiResponsesMessage(message: any): boolean {
  return message?.role === 'assistant' && message.api === 'openai-responses'
    && message.rawStopReason === 'completed' && message.stopReason === 'stop'
    && typeof message.responseId === 'string' && message.responseId.length > 0
    && Number.isSafeInteger(message.usage?.output) && message.usage.output > 0
    && Array.isArray(message.content)
    && message.content.some((part: any) => part?.type === 'text'
      && typeof part.text === 'string' && part.text.trim().length > 0);
}
