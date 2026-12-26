import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { extractTurnFiles, isDeliveryTool } from '@cindy/maker-shared/payload-summary';
import { and, asc, like, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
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

function parse(raw: string | null) {
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function isRoomBoundaryRow(row: CompanionMirrorRow): boolean {
  if (row.clientId.startsWith(COMPANION_DIRECT_CLIENT_PREFIX)
    || row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) {
    return true;
  }
  if (row.role === 'user') {
    const meta = parse(row.agentMeta);
    if (meta && typeof meta === 'object'
      && (meta as { autoReviewUserText?: { kind?: unknown } }).autoReviewUserText?.kind === 'scheduled-continuation') {
      return true;
    }
  }
  return mirrorMessageText(row) !== null;
}

export async function readTurnDeliveries(db: Db, sessionId: string, start: number, end: number) {
  const scope = and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt),
    gt(messages.createdAt, start), lte(messages.createdAt, end));
  const columns = { content: messages.content, toolUseId: messages.toolUseId, meta: messages.agentMeta, at: messages.createdAt };
  const receipts: Array<{ content: string; toolUseId: string | null; meta: string | null; at: number }> = [];
  const calls: typeof receipts = [];
  for (let page = 0; page < 40; page += 1) {
    const rows = await db.select(columns).from(messages).where(and(scope, eq(messages.role, 'tool_result'),
      like(messages.content, '%xdt_delivered_files%'))).orderBy(asc(messages.createdAt), sql`rowid`).limit(50).offset(page * 50);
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
    const matches = calls.filter(c => c.toolUseId === receipt.toolUseId && c.at <= receipt.at);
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
  let beforeAt = row.createdAt;
  let beforeId = row.id;
  let previousAt = 0;
  let boundarySettled = false;
  for (let pages = 0; pages < 20; pages += 1) {
    const rows = await drizzle.select(mirrorColumns).from(messages)
      .where(and(
        visibleRows(sessionId),
        lte(messages.createdAt, beforeAt),
        or(lt(messages.createdAt, beforeAt), and(eq(messages.createdAt, beforeAt), lt(messages.id, beforeId))),
      ))
      .orderBy(desc(messages.createdAt), desc(messages.id)).limit(50);
    const found = rows.find(isRoomBoundaryRow);
    if (found) { previousAt = found.createdAt; boundarySettled = true; break; }
    if (rows.length < 50) { boundarySettled = true; break; }
    const tail = rows[rows.length - 1]!;
    beforeAt = tail.createdAt;
    beforeId = tail.id;
  }
  if (!boundarySettled) previousAt = beforeAt;
  const results = await drizzle.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), eq(messages.role, 'tool_result'),
      gt(messages.createdAt, previousAt), lte(messages.createdAt, row.createdAt)))
    .orderBy(asc(messages.createdAt)).limit(50);
  const images = [...new Set(results.flatMap(result => toolResultImageUrls(result.content)))];
  const mayHaveFiles = results.length === 50 || results.some(result => result.content.includes('xdt_delivered_files'));
  const files = mayHaveFiles ? await readTurnDeliveries(drizzle, sessionId, previousAt, row.createdAt) : [];
  return { images, files };
}

export async function readTurnImageUrls(db: Db, sessionId: string, row: Anchor) {
  return (await readTurnReplyArtifacts(db, sessionId, row)).images;
}

