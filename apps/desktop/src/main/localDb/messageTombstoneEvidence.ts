function parseTombstoneMeta(agentMeta: string | null): Record<string, unknown> | null {
  if (!agentMeta) return null;
  try {
    const parsed: unknown = JSON.parse(agentMeta);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isValidDeletedMessageTombstone(id: string, agentMeta: string | null): boolean {
  const meta = parseTombstoneMeta(agentMeta);
  return meta !== null
    && meta.deleteEvidence === 1
    && meta.messageId === id
    && typeof meta.head === 'boolean'
    && (meta.round === null || typeof meta.round === 'string')
    && (!meta.head || meta.round === id)
    && (meta.tool === null || (typeof meta.tool === 'string' && /^[a-f0-9]{64}$/.test(meta.tool)));
}

export function isDeletedUserHeadTombstone(id: string, agentMeta: string | null): boolean {
  const meta = parseTombstoneMeta(agentMeta);
  return meta !== null
    && meta.deleteEvidence === 1
    && meta.messageId === id
    && meta.head === true
    && meta.round === id
    && (meta.tool === null || (typeof meta.tool === 'string' && /^[a-f0-9]{64}$/.test(meta.tool)));
}
