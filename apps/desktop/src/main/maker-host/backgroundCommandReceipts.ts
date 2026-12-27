const pending = new Map<string, { sessionId: string; confirm: () => void }>();

export function backgroundDeliveryId(runId: string): string {
  return 'bgcmd:' + runId;
}

export function awaitingInlineResult(runId: string): boolean {
  return pending.has(backgroundDeliveryId(runId));
}

export function inlineDeliveryId(content: unknown, depth = 0): string | undefined {
  if (depth > 8) return;
  if (typeof content === 'string') {
    if (!content.includes('bgcmd:bg-')) return;
    try {
      return inlineDeliveryId(JSON.parse(content), depth + 1);
    } catch {
      return;
    }
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      const id = inlineDeliveryId(block, depth + 1);
      if (id) return id;
    }
    return;
  }
  if (!content || typeof content !== 'object') return;
  const value = content as Record<string, unknown>;
  const id = value.deliveryId;
  if (typeof id === 'string' && /^bgcmd:bg-[a-z0-9-]+$/.test(id)) {
    if ('chunks' in value || ('generation' in value && !('id' in value))) {
      if (!value.exit || value.hasMore !== false || value.resetRequired !== false ||
          id !== backgroundDeliveryId(String(value.generation))) return;
    }
    return id;
  }
  for (const field of ['job', 'data', 'content', 'text', 'result']) {
    const receipt = inlineDeliveryId(value[field], depth + 1);
    if (receipt) return receipt;
  }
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
