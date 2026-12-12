import { ORCA_REPORT_PAGE_CHARS } from '@cindy/orca-workflow';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { messages } from '../localDb/schema.js';

export interface OrcaReportPage {
  report_id: string;
  from: string | null;
  created_at_ms: number;
  total_chars: number;
  offset: number;
  text: string;
  next_offset: number | null;
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function orcaWorkerReportText(content: unknown, agentMeta: unknown): { text: string; from: string | null } | null {
  const body = record(content);
  if (body?.orcaSource !== 'worker' || typeof body.content !== 'string') return null;
  const origin = record(record(agentMeta)?.origin);
  if (origin && origin.kind !== 'orca') return null;
  const display = typeof origin?.displayText === 'string' ? origin.displayText : null;
  const label = typeof origin?.senderLabel === 'string' && origin.senderLabel.trim() ? origin.senderLabel.trim() : null;
  return { text: display ?? body.content, from: label };
}

export function pageOrcaReport(reportId: string, report: { text: string; from: string | null; createdAt: number }, offset: number): OrcaReportPage {
  const chars = Array.from(report.text);
  const start = Math.min(Math.max(0, Math.floor(offset)), chars.length);
  const end = Math.min(chars.length, start + ORCA_REPORT_PAGE_CHARS);
  return {
    report_id: reportId,
    from: report.from,
    created_at_ms: report.createdAt,
    total_chars: chars.length,
    offset: start,
    text: chars.slice(start, end).join(''),
    next_offset: end < chars.length ? end : null,
  };
}

export async function readOrcaReportRecord(params: {
  leadSessionId: string;
  reportId: string;
  offset?: number;
}): Promise<OrcaReportPage | null> {
  const reportId = params.reportId.trim();
  if (!reportId || reportId.length > 256) return null;
  const db = getDbClient().drizzle;
  const [directRow] = await db
    .select({ content: messages.content, agentMeta: messages.agentMeta, createdAt: messages.createdAt })
    .from(messages)
    .where(and(
      eq(messages.sessionId, params.leadSessionId),
      eq(messages.clientId, reportId),
      eq(messages.role, 'user'),
      isNull(messages.rewindAt),
    ))
    .limit(1);
  const [row] = directRow ? [directRow] : await db
    .select({ content: messages.content, agentMeta: messages.agentMeta, createdAt: messages.createdAt })
    .from(messages)
    .where(and(
      eq(messages.sessionId, params.leadSessionId),
      eq(messages.role, 'user'),
      isNull(messages.rewindAt),
      isNotNull(messages.agentMeta),
      sql`CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.orcaReportId') END = ${reportId}`,
    ))
    .limit(1);
  if (!row) return null;
  const report = orcaWorkerReportText(row.content, row.agentMeta);
  return report ? pageOrcaReport(reportId, { ...report, createdAt: row.createdAt }, params.offset ?? 0) : null;
}
