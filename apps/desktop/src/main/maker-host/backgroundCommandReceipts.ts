const pending = new Map<string, { sessionId: string; confirm: () => void }>();

export function backgroundDeliveryId(runId: string): string {
  return 'bgcmd:' + runId;
}

export function awaitingInlineResult(runId: string): boolean {
  return pending.has(backgroundDeliveryId(runId));
}

export function inlineDeliveryId(content: unknown): string | undefined {
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return text?.match(/"deliveryId\\*"\s*:\s*\\*"(bgcmd:bg-[a-z0-9-]+)\\*"/)?.[1];
}

export function watchInlineResult(sessionId: string, deliveryId: string, confirm: () => void) {
  const entry = { sessionId, confirm };
  pending.set(deliveryId, entry);
  return () => pending.get(deliveryId) === entry && pending.delete(deliveryId);
}

export function notePersistedJobResult<T extends { sessionId: string; role: string; content: unknown } | null>(message: T): T {
  if (!pending.size || message?.role !== 'tool_result') return message;
  const id = inlineDeliveryId(message.content);
  const entry = id && pending.get(id);
  if (entry && entry.sessionId === message.sessionId) entry.confirm();
  return message;
}
