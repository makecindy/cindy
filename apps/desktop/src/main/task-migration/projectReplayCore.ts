import { createHash } from 'node:crypto';
import type { ProjectCopyReport } from '@cindy/device-link';
import type { DbClient } from '../localDb/client/DbClient.js';
import { collectMediaUrls } from '../session-share/mediaUrlRewrite.pure.js';
import { historyModelLabel, portableHistoryMetadata, projectHandoffId } from '../session-share/projectReplay.pure.js';

export interface HistoryEvidence {
  messages: number;
  mediaReferences: number;
  replay?: 'remote' | 'plugin';
  model?: string;
}

type HistoryRow = {
  clientId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind: string | null;
  createdAt: number;
  rewindAt: number | null;
  kind: string;
  status: string;
  orcaRole: string | null;
};

function invalid(): never {
  throw new Error('MIGRATION_INVALID_TRANSCRIPT');
}

export function validHistoryEvidence(e: HistoryEvidence) {
  return e && Number.isSafeInteger(e.messages) && e.messages > 0 &&
    Number.isSafeInteger(e.mediaReferences) && e.mediaReferences >= 0 &&
    (e.replay === undefined || e.replay === 'remote' || e.replay === 'plugin') &&
    (e.model === undefined || (!!e.replay && historyModelLabel(e.model) === e.model));
}

export async function projectHistoryProof(
  db: Pick<DbClient, 'query'>, id: string, importedReplay = false,
) {
  const rows = await db.query<HistoryRow>(
    `SELECT m.client_id AS clientId,m.role,m.content,m.tool_use_id AS toolUseId,
       m.agent_meta AS agentMeta,m.agent_kind AS agentKind,m.created_at AS createdAt,
       m.rewind_at AS rewindAt,s.agent_kind AS kind,s.status,s.orca_role AS orcaRole
     FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.session_id=?
     AND m.created_at > COALESCE(s.cleared_at,-1) ORDER BY m.created_at,m.rowid`,
    [id],
  );
  if (importedReplay) {
    const last = rows.pop();
    if (!last || last.role !== 'context_rebuild' || last.clientId !== projectHandoffId(id) ||
        last.rewindAt !== last.createdAt) invalid();
    const marker = JSON.parse(last.content);
    if (marker?.consumed !== false || marker.reason !== 'native-session-recovery' ||
        !marker.handoff || marker.sourceAgentKind !== last.kind || marker.sourceProviderId) invalid();
  }
  if (!rows.length) invalid();
  const digest = createHash('sha256');
  let mediaReferences = 0;
  for (const row of rows) {
    mediaReferences += collectMediaUrls(row.content).length;
    const content = row.role === 'agent_switch' || row.role === 'context_rebuild'
      ? portableHistoryMetadata(row.content, row.role) : row.content;
    digest.update(JSON.stringify([
      row.clientId, row.role, content, row.toolUseId, portableHistoryMetadata(row.agentMeta),
      row.agentKind, row.createdAt, row.rewindAt, row.kind, row.status, row.orcaRole,
    ])).update('\n');
  }
  const resumable = rows.some(row => row.rewindAt === null &&
    row.role !== 'error' && row.role !== 'context_rebuild' && row.role !== 'agent_switch');
  return { digest: digest.digest('hex'), messages: rows.length, mediaReferences, resumable };
}

export function summarizeContext(groups: { members: { evidence?: HistoryEvidence }[] }[]) {
  const all = groups.flatMap(g => g.members);
  if (!all.length || !all.every(m => m.evidence)) return;
  const summary: NonNullable<ProjectCopyReport['sessionContext']> = {
    native: 0, replay: 0, remote: 0, messages: 0, mediaReferences: 0, models: [],
  };
  for (const member of all) {
    const item = member.evidence!;
    if (!item.replay) summary.native++;
    else {
      summary.replay++;
      if (item.replay === 'remote') summary.remote++;
      if (item.model && summary.models.length < 8 && !summary.models.includes(item.model))
        summary.models.push(item.model);
    }
    summary.messages += item.messages;
    summary.mediaReferences += item.mediaReferences;
  }
  if (!Number.isSafeInteger(summary.messages) || !Number.isSafeInteger(summary.mediaReferences)) invalid();
  return summary;
}
