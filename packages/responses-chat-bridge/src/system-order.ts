import type { ChatMessage } from './types.js';

export type SystemOrderRejection = 'prefix' | 'leading';

export function classifySystemOrderMessage(message: string): SystemOrderRejection | null {
  const text = message.trim();
  if (/^system message must be at the beginning\.?$/i.test(text)) return 'prefix';
  if (/system messages? are only supported at the beginning of the conversation/i.test(text)) return 'leading';
  return null;
}

export function classifySystemOrderError(status: number, text: string): SystemOrderRejection | null {
  if (status !== 400) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    const error = (body as Record<string, unknown>).error;
    if (typeof error !== 'object' || error === null || Array.isArray(error)) return null;
    const message = (error as Record<string, unknown>).message;
    if (typeof message !== 'string') return null;
    const rejection = classifySystemOrderMessage(message);
    if (rejection) return rejection;
    try {
      body = JSON.parse(message);
    } catch {
      return null;
    }
  }
  return null;
}

export function hasConsecutiveSystemPrefix(messages: ChatMessage[]): boolean {
  let prefixLength = 0;
  while (messages[prefixLength]?.role === 'system') prefixLength += 1;
  return prefixLength > 1 && messages.every((message, index) => (
    index < prefixLength || (message.role !== 'system' && message.role !== 'developer')
  ));
}

export function hasNonLeadingSystemMessage(messages: ChatMessage[]): boolean {
  const isSystem = (message: ChatMessage): boolean => message.role === 'system' || message.role === 'developer';
  const systems = messages.filter(isSystem).length;
  if (systems === 0) return false;
  const prefix = messages.findIndex((message) => !isSystem(message));
  if (prefix === -1) return systems > 1;
  return prefix > 1 || messages.slice(prefix).some(isSystem);
}

export function shouldRetrySystemNormalization(
  rejection: SystemOrderRejection,
  messages: ChatMessage[],
): boolean {
  return rejection === 'prefix'
    ? hasConsecutiveSystemPrefix(messages)
    : hasNonLeadingSystemMessage(messages);
}
