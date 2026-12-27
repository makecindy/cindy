import { and, asc, eq, gt, inArray, isNull, like, sql, type SQL } from 'drizzle-orm';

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
  clientIds: Map<string, Set<string>>;
}

export interface ShownCardWrite {
  sessionId: string;
  clientId: string;
  content: unknown;
}

const shownCardsByClient = new WeakMap<DbClient, Map<string, ShownCards>>();
const pendingWritesByClient = new WeakMap<DbClient, Set<ShownCardWrite>>();

export function mayShowCard(content: unknown): boolean {
  return CARD_ID_IN_CONTENT_RE.test(messageContentToText(content));
}

export function shownCardId(content: unknown): string | null {
  if (typeof content === 'string' && !CARD_ID_IN_CONTENT_RE.test(content)) return null;
  try {
    const parsed: unknown = typeof content === 'string' ? JSON.parse(content) : content;
    const id = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).xdt_card_id : undefined;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function remember(shown: ShownCards, message: { clientId: string; content: unknown }): void {
  const cardId = shownCardId(message.content);
  if (cardId === null) return;
  const clientIds = shown.clientIds.get(cardId) ?? new Set<string>();
  shown.clientIds.set(cardId, clientIds);
  if (clientIds.has(message.clientId)) return;
  clientIds.add(message.clientId);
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

export async function trackShownCardWrite<T>(
  dbClient: DbClient,
  message: ShownCardWrite,
  write: () => T | Promise<T>,
): Promise<T> {
  if (shownCardId(message.content) === null) return write();
  const bySession = shownCardsByClient.get(dbClient);
  const shown = bySession?.get(message.sessionId);
  if (bySession && shown) {
    remember(shown, message);
    if (shown.ready) dropExcess(bySession, message.sessionId);
  }
  const pending = pendingWritesByClient.get(dbClient) ?? new Set<ShownCardWrite>();
  pendingWritesByClient.set(dbClient, pending);
  pending.add(message);
  try {
    return await write();
  } finally {
    pending.delete(message);
  }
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
  const shown: ShownCards = { ready: false, clearedAt, size: 0, clientIds: new Map() };
  for (const write of pendingWritesByClient.get(dbClient) ?? []) if (write.sessionId === sessionId) remember(shown, write);
  bySession.delete(sessionId);
  bySession.set(sessionId, shown);
  const isValid = () => shownCardsByClient.get(dbClient)?.get(sessionId) === shown;
  const db = dbClient.drizzle;
  const rowid = sql<number>`rowid`;
  const readKeys = (range: SQL | undefined, limit: number) => db
    .select({ rowid, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), range))
    .orderBy(asc(messages.createdAt), asc(rowid))
    .limit(limit);
  let last: { rowid: number; createdAt: number } | undefined;
  try {
    while (isCurrent()) {
      const page = last ? await readKeys(and(eq(messages.createdAt, last.createdAt), gt(rowid, last.rowid)), PAGE_ROWS) : [];
      if (page.length < PAGE_ROWS) {
        const after = last?.createdAt ?? clearedAt;
        page.push(...await readKeys(after === null ? undefined : gt(messages.createdAt, after), PAGE_ROWS - page.length));
      }
      const rows = page.length === 0 ? [] : await db
        .select({ clientId: messages.clientId, content: messages.content })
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
      last = page[page.length - 1]!;
    }
    return null;
  } finally {
    if (!shown.ready && isValid()) bySession.delete(sessionId);
  }
}

export async function readShownCardClientIds(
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
    if (shown) return shown.clientIds;
  }
  return null;
}
