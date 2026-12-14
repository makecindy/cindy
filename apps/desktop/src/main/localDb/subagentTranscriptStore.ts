import { and, asc, eq, gt } from 'drizzle-orm';
import type {
  SubagentTranscriptEntry,
  SubagentTranscriptPageResponse,
} from '@cindy/maker-shared/subagent-workspace';
import { redactToolInputForUntrustedBoundary } from '../toolInputRedaction.js';
import { getDbClient } from './client/current.js';
import { subagentTranscriptEntries as entries } from './schema.js';

export async function persistSubagentTranscript(runId: string, raw: unknown, allowedChildren: string[]) {
  if (!Array.isArray(raw) || raw.length === 0) return;
  const byId = new Map<string, { id: string; payload: string; comparable: string }>();
  for (const value of raw) {
    if (
      !value ||
      typeof value !== 'object' ||
      !allowedChildren.includes(value.childId) ||
      typeof value.id !== 'string' ||
      !value.id ||
      value.id.length > 1024 ||
      !['parent', 'subagent', 'peer', 'tool'].includes(value.role) ||
      typeof value.content !== 'string'
    )
      continue;
    const id = JSON.stringify([value.childId, value.id]);
    let toolInputJson: string | undefined;
    if (typeof value.toolInputJson === 'string') {
      try {
        const input = redactToolInputForUntrustedBoundary(
          String(value.toolName ?? ''),
          JSON.parse(value.toolInputJson),
        );
        toolInputJson = JSON.stringify(input)?.slice(0, 32768);
      } catch {
      }
    }
    const entry: Omit<SubagentTranscriptEntry, 'sequence'> = {
      id,
      childId: value.childId,
      role: value.role,
      content: value.content.length > 131072 ? value.content.slice(0, 131071) + '…' : value.content,
      occurredAt: Number.isFinite(value.occurredAt) ? value.occurredAt : Date.now(),
      ...(typeof value.toolName === 'string' ? { toolName: value.toolName.slice(0, 256) } : {}),
      ...(typeof value.toolCallId === 'string' ? { toolCallId: value.toolCallId.slice(0, 512) } : {}),
      ...(value.toolPhase === 'start' || value.toolPhase === 'end' ? { toolPhase: value.toolPhase } : {}),
      ...(toolInputJson ? { toolInputJson } : {}),
      ...(value.isError === true ? { isError: true } : {}),
    };
    const payload = JSON.stringify(entry);
    const comparable = JSON.stringify({ ...entry, occurredAt: 0 });
    const prior = byId.get(id);
    if (prior) {
      if (prior.comparable === comparable) continue;
      byId.delete(id);
    }
    byId.set(id, { id, payload, comparable });
  }
  if (byId.size === 0) return;
  const batch = JSON.stringify([...byId.values()].map(({ id, payload }) => ({ id, payload })));
  await getDbClient().exec(
    `WITH base AS (
       SELECT coalesce(max(revision), 0) AS max_rev
       FROM subagent_transcript_entries
       WHERE run_id = ?
     )
     INSERT INTO subagent_transcript_entries (run_id, event_id, entry, revision)
     SELECT r.id, json_extract(j.value, '$.id'), json_extract(j.value, '$.payload'),
            base.max_rev + CAST(j.key AS INTEGER) + 1
     FROM subagent_runs r
     CROSS JOIN base
     JOIN json_each(?) j
     WHERE r.id = ? AND r.deleted_at IS NULL AND r.rewind_at IS NULL
     ON CONFLICT (run_id, event_id) DO UPDATE SET entry = excluded.entry, revision = excluded.revision
     WHERE json_remove(entry, '$.occurredAt') <> json_remove(excluded.entry, '$.occurredAt')`,
    [runId, batch, runId],
  );
}

export async function readStoredSubagentTranscript(
  runId: string,
  cursor: string | undefined,
  limit: number,
): Promise<SubagentTranscriptPageResponse> {
  const revision = Number(cursor ?? 0);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid transcript cursor');
  const rows = await getDbClient()
    .drizzle.select()
    .from(entries)
    .where(and(eq(entries.runId, runId), gt(entries.revision, revision)))
    .orderBy(asc(entries.revision))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const tailCursor = String(page.at(-1)?.revision ?? revision);
  return {
    supported: true,
    entries: page.map((row) => ({ ...JSON.parse(row.entry), sequence: row.sequence })),
    tailCursor,
    ...(rows.length > limit ? { nextCursor: tailCursor } : {}),
  };
}
