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

export const DELETED_USER_HEAD_TOMBSTONE_SQL = `CASE WHEN json_valid(agent_meta) THEN (
    json_type(agent_meta, '$.deleteEvidence') IN ('integer', 'real')
    AND json_extract(agent_meta, '$.deleteEvidence') = 1
    AND json_type(agent_meta, '$.messageId') = 'text'
    AND json_extract(agent_meta, '$.messageId') = id
    AND json_type(agent_meta, '$.head') = 'true'
    AND json_type(agent_meta, '$.round') = 'text'
    AND json_extract(agent_meta, '$.round') = id
    AND (
      json_type(agent_meta, '$.tool') = 'null'
      OR (
        json_type(agent_meta, '$.tool') = 'text'
        AND length(json_extract(agent_meta, '$.tool')) = 64
        AND json_extract(agent_meta, '$.tool') NOT GLOB '*[^0-9a-f]*'
      )
    )
  ) ELSE 0 END = 1`;

export function remapDeletedUserHeadTombstone(agentMeta: string, childId: string): string {
  const meta = JSON.parse(agentMeta) as { tool?: unknown };
  const tool = typeof meta.tool === 'string' && /^[a-f0-9]{64}$/.test(meta.tool) ? meta.tool : null;
  return JSON.stringify({ deleteEvidence: 1, messageId: childId, head: true, round: childId, tool });
}
