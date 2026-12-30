import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { extractTurnFiles, isDeliveryTool } from '@cindy/maker-shared/payload-summary';
import { CONTINUE_AFTER_ERROR_PROMPT, isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { and, asc, like, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { messages } from '../localDb/schema.js';
import type * as schema from '../localDb/schema.js';
import {
  COMPANION_DIRECT_CLIENT_PREFIX,
  COMPANION_HISTORY_CLIENT_PREFIX,
  mirrorMessageText,
  type CompanionMirrorRow,
} from './mirror.js';
import { toolResultImageUrls } from './replyArtifacts.js';

export const mirrorColumns = {
  id: messages.id, clientId: messages.clientId, role: messages.role, content: messages.content,
  agentMeta: messages.agentMeta, createdAt: messages.createdAt,
};
export const visibleRows = (sessionId: string) => and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt),
  inArray(messages.role, ['user', 'assistant']));

type Db = BetterSQLite3Database<typeof schema>;
type Anchor = { id: string; createdAt: number };
interface TurnWindowRowids {
  startRowid?: number | null;
  endRowid?: number | null;
}

const rowidColumn = sql<number>`rowid`;

function parse(raw: string | null) {
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function isHiddenUserContinuation(meta: Record<string, unknown>): boolean {
  return (meta.autoResume !== undefined && meta.autoResume !== null && meta.autoResume !== false)
    || (meta.botTaskCoordination !== undefined && meta.botTaskCoordination !== null && meta.botTaskCoordination !== false);
}

function isUserContinuationRow(row: CompanionMirrorRow, meta: Record<string, unknown> | null): boolean {
  if (meta && isHiddenUserContinuation(meta)) return true;
  const parsedContent = parse(row.content);
  const content = parsedContent ?? row.content;
  if (isContinuationMessage({ role: row.role, content, agentMeta: meta })) return true;
  const text = typeof content === 'string'
    ? content
    : (content && typeof content === 'object' ? (content as { text?: unknown }).text : undefined);
  return typeof text === 'string' && text.startsWith(CONTINUE_AFTER_ERROR_PROMPT);
}

function isRoomBoundaryRow(row: CompanionMirrorRow): boolean {
  const parsedMeta = parse(row.agentMeta);
  const meta = parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
    ? parsedMeta as Record<string, unknown>
    : null;
  if (row.clientId.startsWith(COMPANION_DIRECT_CLIENT_PREFIX)) {
    return !(row.role === 'user' && meta?.delivery === 'steer');
  }
  if (row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) {
    return row.role === 'user';
  }
  if (row.role === 'user') {
    if (isUserContinuationRow(row, meta)) return false;
    const autoReview = meta?.autoReviewUserText as { kind?: unknown; interrupted?: unknown } | undefined;
    if (autoReview?.kind === 'scheduled-continuation') return true;
    if (autoReview?.kind === 'delegated-continuation' && autoReview.interrupted !== true && meta?.delivery !== 'steer') {
      return true;
    }
  }
  return mirrorMessageText(row) !== null;
}

function artifactWindowScope(
  sessionId: string,
  start: number,
  end: number,
  bounds?: TurnWindowRowids,
) {
  const startRowid = bounds?.startRowid ?? null;
  const endRowid = bounds?.endRowid ?? null;
  const afterStart = startRowid === null
    ? gt(messages.createdAt, start)
    : and(
        gte(messages.createdAt, start),
        or(gt(messages.createdAt, start), and(eq(messages.createdAt, start), gt(rowidColumn, startRowid))),
      );
  const upToEnd = endRowid === null
    ? lte(messages.createdAt, end)
    : and(
        lte(messages.createdAt, end),
        or(lt(messages.createdAt, end), and(eq(messages.createdAt, end), lte(rowidColumn, endRowid))),
      );
  return and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), afterStart, upToEnd);
}

export async function readTurnDeliveries(
  db: Db,
  sessionId: string,
  start: number,
  end: number,
  bounds?: TurnWindowRowids,
) {
  const scope = artifactWindowScope(sessionId, start, end, bounds);
  const columns = {
    content: messages.content,
    toolUseId: messages.toolUseId,
    meta: messages.agentMeta,
    at: messages.createdAt,
    rowid: rowidColumn,
  };
  const receipts: Array<{ content: string; toolUseId: string | null; meta: string | null; at: number; rowid: number }> = [];
  const calls: typeof receipts = [];
  for (let page = 0; page < 40; page += 1) {
    const rows = await db.select(columns).from(messages).where(and(scope, eq(messages.role, 'tool_result'),
      like(messages.content, '%xdt_delivered_files%'))).orderBy(asc(messages.createdAt), rowidColumn).limit(50).offset(page * 50);
    receipts.push(...rows);
    if (rows.length < 50) break;
  }
  const ids = [...new Set(receipts.flatMap(r => r.toolUseId ? [r.toolUseId] : []))];
  if (!ids.length) return [];
  for (let i = 0; i < ids.length; i += 100) {
    calls.push(...await db.select(columns).from(messages).where(and(scope, eq(messages.role, 'tool_use'),
      inArray(messages.toolUseId, ids.slice(i, i + 100)))));
  }
  const files = new Map<string, string>();
  for (const receipt of receipts) {
    const matches = calls.filter(c => c.toolUseId === receipt.toolUseId
      && (c.at < receipt.at || (c.at === receipt.at && c.rowid <= receipt.rowid)));
    if (matches.length !== 1) continue;
    const call = matches[0]!;
    if ([call, receipt].some(entry => {
      const meta = parse(entry.meta);
      return meta?.parentToolUseId || meta?.parent_tool_use_id || meta?.failedSamplingAttempt || meta?.botPrivateReply
        || (typeof meta?.parentUuid === 'string' && isSubagentParentToolUseId(meta.parentUuid));
    })) continue;
    const tool = parseMessageToolUse({ role: 'tool_use', content: parse(call.content) });
    const name = tool.mcpToolName ?? tool.toolName;
    if (!isDeliveryTool(name)) continue;
    const value = parse(receipt.content);
    for (const file of extractTurnFiles(name, typeof value === 'string' ? value : receipt.content)) {
      if (!new URL(file.url).searchParams.has('remoteHostId')) files.set(file.path, file.url);
    }
  }
  return [...files.values()];
}

export async function readTurnReplyArtifacts(drizzle: Db, sessionId: string, row: Anchor) {
  const anchorRows = await drizzle.select({ rowid: rowidColumn }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.id, row.id))).limit(1);
  const anchorRowid: number | null = anchorRows[0]?.rowid ?? null;
  let beforeAt = row.createdAt;
  let beforeRowid: number | null = anchorRowid;
  let previousAt = 0;
  let previousRowid: number | null = null;
  let boundarySettled = false;
  for (let pages = 0; pages < 20; pages += 1) {
    const cursor = beforeRowid === null
      ? lte(messages.createdAt, beforeAt)
      : and(
          lte(messages.createdAt, beforeAt),
          or(lt(messages.createdAt, beforeAt), and(eq(messages.createdAt, beforeAt), lt(rowidColumn, beforeRowid))),
        );
    const rows: Array<CompanionMirrorRow & { createdAt: number; rowid: number }> = await drizzle
      .select({ ...mirrorColumns, rowid: rowidColumn })
      .from(messages)
      .where(and(visibleRows(sessionId), cursor))
      .orderBy(desc(messages.createdAt), desc(rowidColumn))
      .limit(50);
    const found = rows.find(isRoomBoundaryRow);
    if (found) { previousAt = found.createdAt; previousRowid = found.rowid; boundarySettled = true; break; }
    if (rows.length < 50) { boundarySettled = true; break; }
    const tail = rows[rows.length - 1]!;
    beforeAt = tail.createdAt;
    beforeRowid = tail.rowid;
  }
  if (!boundarySettled) {
    previousAt = beforeAt;
    previousRowid = beforeRowid;
  }
  const bounds: TurnWindowRowids = { startRowid: previousRowid, endRowid: anchorRowid };
  const results = await drizzle.select({ content: messages.content }).from(messages)
    .where(and(artifactWindowScope(sessionId, previousAt, row.createdAt, bounds), eq(messages.role, 'tool_result')))
    .orderBy(asc(messages.createdAt), rowidColumn).limit(50);
  const images = [...new Set(results.flatMap(result => toolResultImageUrls(result.content)))];
  const mayHaveFiles = results.length === 50 || results.some(result => result.content.includes('xdt_delivered_files'));
  const files = mayHaveFiles ? await readTurnDeliveries(drizzle, sessionId, previousAt, row.createdAt, bounds) : [];
  return { images, files };
}

export async function readTurnImageUrls(db: Db, sessionId: string, row: Anchor) {
  return (await readTurnReplyArtifacts(db, sessionId, row)).images;
}

