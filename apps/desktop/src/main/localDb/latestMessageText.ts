import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';

import { extractText } from '../sessionTaskSummary.logic.js';

import { getDbClient } from './client/current.js';
import type { DbClient } from './client/DbClient.js';
import { extractMessagePreview } from './mapper.js';
import { messages, sessions } from './schema.js';
import { EMPTY_ASSISTANT_CONTENT_SQL } from './sessionListProjection.sql.js';
import {
  isTitleTurnBoundaryUser,
  isVisibleTitleUser,
  selectRecentTitleMessages,
  type TitleMessageCandidate,
} from './latestMessageText.logic.js';

export interface LatestMessage {
  text: string;
  createdAt: number | null;
}

export interface RecentMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number | null;
  rowid: number;
}

export interface OpeningMessage {
  text: string;
  createdAt: number | null;
  rowid: number | null;
}

export interface RegenerateTitleMaterial {
  opening: OpeningMessage;
  recent: RecentMessage[];
}

const messageRowid = sql<number>`rowid`;
const joinedMessageRowid = sql<number>`"messages"."rowid"`;

export interface LatestVisiblePreviewRow {
  clientId: string;
  content: string;
  role: string;
  createdAt: number;
}

export async function latestVisiblePreviewRow(
  sessionId: string,
  client: DbClient = getDbClient(),
): Promise<LatestVisiblePreviewRow | null> {
  const [row] = await client
    .drizzle.select({
      clientId: messages.clientId,
      content: messages.content,
      role: messages.role,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(sessions, eq(messages.sessionId, sessions.id))
    .where(
      and(
        eq(messages.sessionId, sessionId),
        sql`${messages.role} IN ('user', 'assistant')`,
        isNull(messages.rewindAt),
        sql`(${messages.role} != 'assistant' OR ${messages.content} NOT IN ${sql.raw(EMPTY_ASSISTANT_CONTENT_SQL)})`,
        sql`(${messages.agentMeta} IS NULL OR CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.autoResume') END IS NOT 1)`,
        or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(joinedMessageRowid))
    .limit(1);
  return row ?? null;
}

export async function latestVisiblePreview(
  sessionId: string,
  client: DbClient = getDbClient(),
): Promise<string | null> {
  const row = await latestVisiblePreviewRow(sessionId, client);
  return extractMessagePreview(row?.content, row?.role);
}

const OPENING_SCAN_LIMIT = 15;

const TITLE_MESSAGE_PAGE_SIZE = 128;
const TITLE_MESSAGE_MAX_RAW_SCAN = 4096;

interface RecentTitleDbRow {
  role: string;
  content: string;
  toolUseId: string | null;
  createdAt: number;
  agentMeta: string | null;
  rowid: number;
}

function toTitleMessageCandidate(
  row: RecentTitleDbRow,
  preferHookUserText: boolean,
): TitleMessageCandidate | null {
  const role = row.role === 'user' ? 'user' : 'assistant';
  const agentMeta = parseTitleAgentMeta(row.agentMeta);
  const text = extractTitleMessageText(row.content, role, agentMeta, preferHookUserText);
  if (!text) return null;
  return {
    role,
    text,
    createdAt: row.createdAt ?? null,
    rowid: row.rowid,
    toolUseId: row.toolUseId ?? null,
    agentMeta,
  };
}

function extractTitleMessageText(
  content: string,
  role: 'user' | 'assistant',
  agentMeta: Record<string, unknown> | null,
  preferHookUserText: boolean,
): string {
  const source = agentMeta?.hookSource;
  if (
    preferHookUserText &&
    role === 'user' &&
    source &&
    typeof source === 'object' &&
    !Array.isArray(source)
  ) {
    const userText = (source as Record<string, unknown>).userText;
    if (typeof userText === 'string' && userText.trim()) {
      return extractText(JSON.stringify({ text: userText.trim() }), role);
    }
  }
  return extractText(content, role);
}

function parseTitleAgentMeta(raw: string | null): Record<string, unknown> | null {
  let agentMeta: Record<string, unknown> | null = null;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        agentMeta = parsed as Record<string, unknown>;
      }
    } catch {
    }
  }
  return agentMeta;
}

function selectionStartsAtCompleteTurn(
  selected: readonly RecentMessage[],
  candidates: readonly TitleMessageCandidate[],
): boolean {
  const first = selected[0];
  if (!first || first.role !== 'user') return false;
  const source = candidates.find((candidate) => candidate.rowid === first.rowid);
  return source ? isTitleTurnBoundaryUser(source.agentMeta) : false;
}

interface TitleHistoryBounds {
  clearedAt: number | null;
  sideChatCreatedAt: number | null;
}

async function sessionClearedAt(sessionId: string, client: DbClient = getDbClient()): Promise<number | null> {
  const [sess] = await client
    .drizzle.select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return sess?.clearedAt ?? null;
}

async function sessionTitleHistoryBounds(
  sessionId: string,
  client: DbClient = getDbClient(),
): Promise<TitleHistoryBounds> {
  const [sess] = await client
    .drizzle.select({
      clearedAt: sessions.clearedAt,
      source: sessions.source,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return {
    clearedAt: sess?.clearedAt ?? null,
    sideChatCreatedAt:
      sess?.source === 'side-chat' && typeof sess.createdAt === 'number'
        ? sess.createdAt
        : null,
  };
}

function titleHistoryBoundConditions(bounds: TitleHistoryBounds) {
  return [
    ...(bounds.clearedAt != null ? [gt(messages.createdAt, bounds.clearedAt)] : []),
    ...(bounds.sideChatCreatedAt != null ? [gte(messages.createdAt, bounds.sideChatCreatedAt)] : []),
  ];
}

export async function latestMessage(
  sessionId: string,
  role: 'user' | 'assistant',
  client: DbClient = getDbClient(),
): Promise<LatestMessage> {
  const db = client.drizzle;
  const clearedAt = await sessionClearedAt(sessionId, client);
  const conds = [
    eq(messages.sessionId, sessionId),
    eq(messages.role, role),
    sql`${messages.role} IN ('user', 'assistant')`,
    isNull(messages.rewindAt),
  ];
  if (clearedAt != null) conds.push(gt(messages.createdAt, clearedAt));
  const [row] = await db
    .select({ content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  return { text: extractText(row?.content, role), createdAt: row?.createdAt ?? null };
}

export async function latestMessageText(
  sessionId: string,
  role: 'user' | 'assistant',
  client: DbClient = getDbClient(),
): Promise<string> {
  return (await latestMessage(sessionId, role, client)).text;
}

const NON_EMPTY_SCAN_LIMIT = 20;

export async function latestNonEmptyMessageText(
  sessionId: string,
  role: 'user' | 'assistant',
): Promise<string> {
  const db = getDbClient().drizzle;
  const clearedAt = await sessionClearedAt(sessionId);
  const conds = [
    eq(messages.sessionId, sessionId),
    eq(messages.role, role),
    sql`${messages.role} IN ('user', 'assistant')`,
    isNull(messages.rewindAt),
  ];
  if (clearedAt != null) conds.push(gt(messages.createdAt, clearedAt));
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(NON_EMPTY_SCAN_LIMIT);
  for (const row of rows) {
    const text = extractText(row.content, role);
    if (text.trim()) return text;
  }
  return '';
}

async function recentMessagesWithClearedAt(
  sessionId: string,
  limit: number,
  bounds: TitleHistoryBounds,
  snapshotUpperRowid: number | null,
  latestTurnIsInFlight: boolean,
  preferHookUserText: boolean,
  client: DbClient = getDbClient(),
): Promise<RecentMessage[]> {
  if (limit <= 0 || snapshotUpperRowid == null) return [];
  const db = client.drizzle;
  const boundConds = titleHistoryBoundConditions(bounds);
  const conds = [
    eq(messages.sessionId, sessionId),
    sql`${messages.role} IN ('user', 'assistant')`,
    isNull(messages.rewindAt),
    ...boundConds,
  ];
  let cursor: { createdAt: number; rowid: number } | null = null;
  let scannedRawRows = 0;
  const candidates: TitleMessageCandidate[] = [];
  const knownToolUseIds = new Set<string>();
  const checkedParentIds = new Set<string>();
  let selected: RecentMessage[] = [];

  while (scannedRawRows < TITLE_MESSAGE_MAX_RAW_SCAN) {
    const pageLimit = Math.min(
      TITLE_MESSAGE_PAGE_SIZE,
      TITLE_MESSAGE_MAX_RAW_SCAN - scannedRawRows,
    );
    const cursorCond = cursor
      ? sql`(${messages.createdAt}, ${messageRowid}) < (${cursor.createdAt}, ${cursor.rowid})`
      : undefined;
    const rows = (await db
      .select({
        role: messages.role,
        content: messages.content,
        toolUseId: messages.toolUseId,
        createdAt: messages.createdAt,
        agentMeta: messages.agentMeta,
        rowid: messageRowid,
      })
      .from(messages)
      .where(
        and(...conds, lte(messageRowid, snapshotUpperRowid), ...(cursorCond ? [cursorCond] : [])),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(pageLimit)) as RecentTitleDbRow[];

    if (rows.length === 0) break;
    scannedRawRows += rows.length;
    cursor = {
      createdAt: rows[rows.length - 1].createdAt,
      rowid: rows[rows.length - 1].rowid,
    };

    const pageCandidates = rows
      .map((row) => toTitleMessageCandidate(row, preferHookUserText))
      .filter((candidate): candidate is TitleMessageCandidate => candidate !== null);
    candidates.push(...pageCandidates);
    for (const candidate of pageCandidates) {
      if (candidate.toolUseId) knownToolUseIds.add(candidate.toolUseId);
    }

    const uncheckedParentIds: string[] = [];
    for (const candidate of pageCandidates) {
      const parentUuid = candidate.agentMeta?.parentUuid;
      if (typeof parentUuid !== 'string' || !parentUuid || checkedParentIds.has(parentUuid)) {
        continue;
      }
      checkedParentIds.add(parentUuid);
      uncheckedParentIds.push(parentUuid);
    }
    if (uncheckedParentIds.length > 0) {
      const toolRows = await db
        .select({ toolUseId: messages.toolUseId })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sessionId),
            inArray(messages.role, ['tool_use', 'tool_result']),
            inArray(messages.toolUseId, uncheckedParentIds),
            isNull(messages.rewindAt),
            lte(messageRowid, snapshotUpperRowid),
            ...boundConds,
          ),
        );
      for (const row of toolRows) {
        if (row.toolUseId) knownToolUseIds.add(row.toolUseId);
      }
    }

    selected = selectRecentTitleMessages(candidates, limit, knownToolUseIds, latestTurnIsInFlight);
    if (selected.length >= limit && selectionStartsAtCompleteTurn(selected, candidates)) break;
    if (rows.length < pageLimit) break;
  }

  return selected;
}

export async function recentConversationMessages(
  sessionId: string,
  limit: number,
  client: DbClient = getDbClient(),
): Promise<RecentMessage[]> {
  const [clearedAt, snapshot] = await Promise.all([
    sessionClearedAt(sessionId, client),
    client.drizzle.select({ rowid: sql<number | null>`max(${messageRowid})` })
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .get(),
  ]);
  return recentMessagesWithClearedAt(sessionId, limit, { clearedAt, sideChatCreatedAt: null }, snapshot?.rowid ?? null, false, true, client);
}

export async function firstUserMessageWithClearedAt(
  sessionId: string,
  clearedAt: number | null | TitleHistoryBounds,
  snapshotUpperRowid: number | null | undefined,
  preferHookUserText: boolean,
  client: DbClient = getDbClient(),
): Promise<OpeningMessage> {
  if (snapshotUpperRowid === null) return { text: '', createdAt: null, rowid: null };
  const db = client.drizzle;
  const conds = [
    eq(messages.sessionId, sessionId),
    eq(messages.role, 'user'),
    sql`${messages.role} IN ('user', 'assistant')`,
    isNull(messages.rewindAt),
  ];
  if (snapshotUpperRowid !== undefined) conds.push(lte(messageRowid, snapshotUpperRowid));
  if (typeof clearedAt === 'object' && clearedAt !== null) conds.push(...titleHistoryBoundConditions(clearedAt));
  else if (clearedAt != null) conds.push(gt(messages.createdAt, clearedAt));
  const rows = await db
    .select({
      content: messages.content,
      createdAt: messages.createdAt,
      rowid: messageRowid,
      agentMeta: messages.agentMeta,
    })
    .from(messages)
    .where(and(...conds))
    .orderBy(asc(messages.createdAt), asc(messageRowid))
    .limit(OPENING_SCAN_LIMIT);
  for (const row of rows) {
    const agentMeta = parseTitleAgentMeta(row.agentMeta);
    if (!isVisibleTitleUser(agentMeta)) continue;
    const text = extractTitleMessageText(row.content, 'user', agentMeta, preferHookUserText);
    if (text) return { text, createdAt: row.createdAt ?? null, rowid: row.rowid };
  }
  return { text: '', createdAt: null, rowid: null };
}

export async function regenerateTitleMaterial(
  sessionId: string,
  recentLimit: number,
  latestTurnIsInFlight: boolean | (() => boolean) = false,
  options: { preferHookUserText?: boolean } = {},
): Promise<RegenerateTitleMaterial> {
  const readLatestTurnIsInFlight = (): boolean =>
    typeof latestTurnIsInFlight === 'function'
      ? latestTurnIsInFlight() === true
      : latestTurnIsInFlight;
  const inFlightBeforeSnapshot = readLatestTurnIsInFlight();
  const snapshotPromise = getDbClient()
    .drizzle.select({ rowid: sql<number | null>`max(${messageRowid})` })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .get();
  const inFlightAfterSnapshotSubmit = readLatestTurnIsInFlight();
  const [bounds, snapshot] = await Promise.all([sessionTitleHistoryBounds(sessionId), snapshotPromise]);
  const snapshotUpperRowid = snapshot?.rowid ?? null;
  const snapshotLatestTurnIsInFlight = inFlightBeforeSnapshot || inFlightAfterSnapshotSubmit;
  const [recent, opening] = await Promise.all([
    recentMessagesWithClearedAt(
      sessionId,
      recentLimit,
      bounds,
      snapshotUpperRowid,
      snapshotLatestTurnIsInFlight,
      options.preferHookUserText === true,
    ),
    firstUserMessageWithClearedAt(
      sessionId,
      bounds,
      snapshotUpperRowid,
      options.preferHookUserText === true,
    ),
  ]);
  return { recent, opening };
}
