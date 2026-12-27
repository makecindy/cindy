import { and, asc, eq, gt, gte, inArray, isNull, like, or, sql } from 'drizzle-orm';

import type { DbClient } from '../localDb/client/DbClient.js';
import { messages } from '../localDb/schema.js';
import { messageContentToText } from './prRefExtractor.js';

const CARD_ID_IN_CONTENT_RE = /xdt_card_id/;
const CARD_ID_IN_CONTENT_LIKE = '%xdt_card_id%';

const MAX_SESSIONS = 200;
const MAX_MESSAGES = 20_000;
const PAGE_ROWS = 500;

interface ShownCards {
  ready: boolean;
  clearedAt: number | null;
  size: number;
  messageIds: Map<string, Set<string>>;
}

const shownCardsByClient = new WeakMap<DbClient, Map<string, ShownCards>>();

export function mayShowCard(content: unknown): boolean {
  return CARD_ID_IN_CONTENT_RE.test(messageContentToText(content));
}

export function shownCardId(content: unknown): string | null {
  const text = messageContentToText(content);
  if (!CARD_ID_IN_CONTENT_RE.test(text)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    const id = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).xdt_card_id : undefined;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function remember(shown: ShownCards, message: { id: string; content: unknown }): void {
  const cardId = shownCardId(message.content);
  if (cardId === null) return;
  const messageIds = shown.messageIds.get(cardId) ?? new Set<string>();
  shown.messageIds.set(cardId, messageIds);
  if (messageIds.has(message.id)) return;
  messageIds.add(message.id);
  shown.size += 1;
}

function dropExcess(bySession: Map<string, ShownCards>, sessionId: string): void {
  if (bySession.get(sessionId)!.size > MAX_MESSAGES) bySession.delete(sessionId);
  let total = 0;
  for (const shown of bySession.values()) total += shown.size;
  for (const [id, shown] of bySession) {
    if (bySession.size <= MAX_SESSIONS && total <= MAX_MESSAGES) return;
    if (!shown.ready) continue;
    bySession.delete(id);
    total -= shown.size;
  }
}

export function noteShownCard(dbClient: DbClient, message: { id: string; sessionId: string; content: unknown }): void {
  const bySession = shownCardsByClient.get(dbClient);
  const shown = bySession?.get(message.sessionId);
  if (!bySession || !shown) return;
  remember(shown, message);
  if (shown.ready) dropExcess(bySession, message.sessionId);
}

export function invalidateShownCards(dbClient: DbClient, sessionId?: string): void {
  if (sessionId === undefined) shownCardsByClient.delete(dbClient);
  else shownCardsByClient.get(dbClient)?.delete(sessionId);
}

async function loadShownCards(
  dbClient: DbClient,
  sessionId: string,
  clearedAt: number | null,
  isCurrent: () => boolean,
): Promise<ShownCards | null> {
  const bySession = shownCardsByClient.get(dbClient) ?? new Map<string, ShownCards>();
  shownCardsByClient.set(dbClient, bySession);
  const shown: ShownCards = { ready: false, clearedAt, size: 0, messageIds: new Map() };
  bySession.delete(sessionId);
  bySession.set(sessionId, shown);
  const isValid = () => shownCardsByClient.get(dbClient)?.get(sessionId) === shown;
  const db = dbClient.drizzle;
  const rowid = sql<number>`rowid`;
  let unread = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  try {
    while (isCurrent()) {
      const page = await db
        .select({ rowid, createdAt: messages.createdAt })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), unread))
        .orderBy(asc(messages.createdAt), asc(rowid))
        .limit(PAGE_ROWS);
      const rows = page.length === 0 ? [] : await db
        .select({ id: messages.id, content: messages.content })
        .from(messages)
        .where(and(
          inArray(rowid, page.map(row => row.rowid)),
          eq(messages.role, 'tool_result'),
          isNull(messages.rewindAt),
          like(messages.content, CARD_ID_IN_CONTENT_LIKE),
        ));
      if (!isValid()) return null;
      for (const row of rows) remember(shown, row);
      if (page.length < PAGE_ROWS) {
        shown.ready = true;
        dropExcess(bySession, sessionId);
        return shown;
      }
      const last = page[page.length - 1]!;
      unread = and(
        gte(messages.createdAt, last.createdAt),
        or(gt(messages.createdAt, last.createdAt), gt(rowid, last.rowid)),
      );
    }
    return null;
  } finally {
    if (!shown.ready && isValid()) bySession.delete(sessionId);
  }
}

export async function readShownCardMessageIds(
  dbClient: DbClient,
  sessionId: string,
  clearedAt: number | null,
  isCurrent: () => boolean,
): Promise<ReadonlyMap<string, ReadonlySet<string>> | null> {
  while (isCurrent()) {
    const known = shownCardsByClient.get(dbClient)?.get(sessionId);
    const shown = known?.ready && known.clearedAt === clearedAt
      ? known
      : await loadShownCards(dbClient, sessionId, clearedAt, isCurrent);
    if (shown) return shown.messageIds;
  }
  return null;
}
