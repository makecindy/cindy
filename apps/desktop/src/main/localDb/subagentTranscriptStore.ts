import { and, asc, eq, gt } from 'drizzle-orm';
import type {
  SubagentTranscriptEntry,
  SubagentTranscriptPageResponse,
} from '@cindy/maker-shared/subagent-workspace';
import { redactToolInputForUntrustedBoundary } from '../toolInputRedaction.js';
import { getDbClient } from './client/current.js';
import { subagentTranscriptEntries as entries } from './schema.js';

export async function persistSubagentTranscript(runId: string, raw: unknown, allowedChildren: string[]) {
  if (!Array.isArray(raw)) return;
  const db = getDbClient();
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
      ...(typeof value.mcpInvocationId === 'string' ? { mcpInvocationId: value.mcpInvocationId.slice(0, 128) } : {}),
      ...(value.isError === true ? { isError: true } : {}),
    };
    const payload = JSON.stringify(entry);
    await db.exec(
      `INSERT INTO subagent_transcript_entries (run_id, event_id, entry, revision)
       SELECT id, ?, ?, (SELECT coalesce(max(revision), 0) + 1 FROM subagent_transcript_entries WHERE run_id = ?)
       FROM subagent_runs WHERE id = ? AND deleted_at IS NULL AND rewind_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM subagent_transcript_entries WHERE run_id = ? AND event_id = ?
           AND json_remove(entry, '$.occurredAt') = json_remove(?, '$.occurredAt'))
       ON CONFLICT (run_id, event_id) DO UPDATE SET entry = excluded.entry, revision = excluded.revision
       WHERE json_remove(entry, '$.occurredAt') <> json_remove(excluded.entry, '$.occurredAt')`,
      [id, payload, runId, runId, runId, id, payload],
    );
  }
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
