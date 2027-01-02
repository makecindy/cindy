import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current';
import type * as schema from '../localDb/schema';
import { ghostCards, messages, sessions } from '../localDb/schema';
import type { GhostCardRow } from './cardService';
import { ghostCardRootCallId, GHOST_CARD_SPAWN_SEP } from '../../shared/ghost';
import { readTaskPr, TASK_PR_BATCH_SIZE, TASK_PR_MARKER, type PluginTaskPr } from '../../shared/ghostCardTaskPr.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type GhostCardDb = BetterSQLite3Database<typeof schema>;

function defaultDb(): GhostCardDb {
  return getDbClient().drizzle;
}

export const GHOST_CARDS_MAX_ROWS = 5000;
const GC_SAMPLE_EVERY = 32;

let insertCounter = 0;

async function pruneAfterInsert(db: GhostCardDb): Promise<void> {
  insertCounter += 1;
  if (insertCounter % GC_SAMPLE_EVERY === 0) {
    await pruneGhostCards(db);
  }
}

function replaceExisting({ html, height, v, updatedAt }: GhostCardRow) {
  return { target: ghostCards.callId, set: { html, height, v, updatedAt } };
}

export async function upsertGhostCard(
  row: GhostCardRow,
  db: GhostCardDb = defaultDb(),
): Promise<void> {
  await db
    .insert(ghostCards)
    .values({
      callId: row.callId,
      ghostId: row.ghostId,
      sessionId: row.sessionId,
      html: row.html,
      height: row.height,
      v: row.v,
      updatedAt: row.updatedAt,
    })
    .onConflictDoUpdate(replaceExisting(row));
  await pruneAfterInsert(db);
}

export async function upsertReplyCard(
  row: GhostCardRow & { sessionId: string },
  db: GhostCardDb = defaultDb(),
): Promise<boolean> {
  const undone = db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.sessionId, row.sessionId), eq(messages.clientId, row.callId), isNotNull(messages.rewindAt)));
  const { changes } = await db.insert(ghostCards)
    .select(sql`SELECT ${row.callId}, ${row.ghostId}, ${row.sessionId}, ${row.html}, ${row.height}, ${row.v}, ${row.updatedAt} WHERE ${notExists(undone)}`)
    .onConflictDoUpdate(replaceExisting(row))
    .run();
  if (changes === 0) return false;
  await pruneAfterInsert(db);
  return true;
}

export interface GhostCardRecord {
  callId: string;
  ghostId: string;
  sessionId: string | null;
  html: string;
  height: number;
  v: number;
  updatedAt?: number;
}

export async function getGhostCard(
  callId: string,
  db: GhostCardDb = defaultDb(),
): Promise<GhostCardRecord | null> {
  const rows = await db
    .select({
      callId: ghostCards.callId,
      ghostId: ghostCards.ghostId,
      sessionId: ghostCards.sessionId,
      html: ghostCards.html,
      height: ghostCards.height,
      v: ghostCards.v,
      updatedAt: ghostCards.updatedAt,
    })
    .from(ghostCards)
    .where(eq(ghostCards.callId, callId))
    .limit(1);
  return rows[0] ?? null;
}

export async function listGhostCardsBySession(
  sessionId: string,
  db: GhostCardDb = defaultDb(),
): Promise<GhostCardRecord[]> {
  return db
    .select({
      callId: ghostCards.callId,
      ghostId: ghostCards.ghostId,
      sessionId: ghostCards.sessionId,
      html: ghostCards.html,
      height: ghostCards.height,
      v: ghostCards.v,
      updatedAt: ghostCards.updatedAt,
    })
    .from(ghostCards)
    .where(eq(ghostCards.sessionId, sessionId));
}

export async function listTaskPrCards(query: unknown): Promise<{ taskPrs: PluginTaskPr[] }> {
  const ids = query && typeof query === 'object' && 'taskPrSessionIds' in query ? query.taskPrSessionIds : null;
  if (!Array.isArray(ids) || !ids.length || ids.length > TASK_PR_BATCH_SIZE ||
      ids.some(id => typeof id !== 'string' || !id || id.length > 128)) {
    throwIpcError('INVALID_PARAMS', 'Invalid task list');
  }
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return { taskPrs: [] };
  const db = owner.client.drizzle;
  const isCurrent = () => owner === getCurrentDbClientSnapshot();
  const visible = and(isNull(messages.rewindAt), or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)));
  const split = sql`instr(${ghostCards.callId}, ${GHOST_CARD_SPAWN_SEP})`;
  const root = sql`case when ${split} > 0 then substr(${ghostCards.callId}, 1, ${split} - 1) else ${ghostCards.callId} end`;
  const rows = await db.select({
    sessionId: ghostCards.sessionId, ghostId: ghostCards.ghostId, callId: ghostCards.callId,
    updatedAt: ghostCards.updatedAt, html: ghostCards.html, direct: messages.clientId,
  }).from(ghostCards).innerJoin(sessions, eq(sessions.id, ghostCards.sessionId))
    .leftJoin(messages, and(eq(messages.sessionId, sessions.id), eq(messages.clientId, root), visible))
    .where(and(inArray(ghostCards.sessionId, ids), sql`instr(${ghostCards.html}, ${TASK_PR_MARKER}) > 0`));
  const taskPrs: PluginTaskPr[] = [];
  const indirect: PluginTaskPr[] = [];
  for (const { html, sessionId, direct, ...card } of rows) {
    const pr = readTaskPr(html);
    if (sessionId && pr) (direct === null ? indirect : taskPrs).push({ ...card, sessionId, ...pr });
  }
  if (indirect.length && isCurrent()) {
    const requested = [...new Set(indirect.map(card => ghostCardRootCallId(card.callId)))];
    const toolRoot = sql<string>`case when json_valid(${messages.content}) then json_extract(${messages.content}, '$.xdt_card_id') end`;
    const results = await db.selectDistinct({ sessionId: messages.sessionId, root: toolRoot }).from(messages)
      .innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(inArray(messages.sessionId, [...new Set(indirect.map(card => card.sessionId))]),
        eq(messages.role, 'tool_result'), visible, sql`instr(${messages.content}, 'xdt_card_id') > 0`,
        sql`${toolRoot} in (select value from json_each(${JSON.stringify(requested)}))`));
    const roots = new Map<string, Set<string>>();
    for (const { sessionId, root } of results) {
      if (!roots.has(sessionId)) roots.set(sessionId, new Set());
      roots.get(sessionId)!.add(root);
    }
    taskPrs.push(...indirect.filter(card => roots.get(card.sessionId)?.has(ghostCardRootCallId(card.callId))));
  }
  return { taskPrs: isCurrent() ? taskPrs : [] };
}

export async function listTaskShortcutCards(sessionId: string, db: GhostCardDb = defaultDb()) {
  const recent = db.select({ callId: ghostCards.callId }).from(ghostCards)
    .where(eq(ghostCards.sessionId, sessionId)).orderBy(desc(ghostCards.updatedAt), desc(sql`rowid`)).limit(256);
  return db.select({
    callId: ghostCards.callId, ghostId: ghostCards.ghostId, sessionId: ghostCards.sessionId, html: ghostCards.html,
  }).from(ghostCards).where(and(
    inArray(ghostCards.callId, recent),
    sql`instr(${ghostCards.html}, 'data-ghost-task-shortcut="') > 0`,
  )).orderBy(desc(ghostCards.updatedAt), asc(ghostCards.callId)).limit(32);
}

export async function listTaskArchiveCards(sessionId: string, db: GhostCardDb = defaultDb()) {
  return db.select({ html: ghostCards.html, updatedAt: ghostCards.updatedAt }).from(ghostCards).where(and(
    eq(ghostCards.sessionId, sessionId),
    sql`instr(${ghostCards.html}, 'data-ghost-task-archive-auto') > 0`,
  ));
}

export async function listGhostSpawnCallIds(
  sessionId: string, rootCallId: string, ghostId: string,
  after: string | undefined, limit: number, db: GhostCardDb = defaultDb(),
): Promise<string[]> {
  const prefix = rootCallId + GHOST_CARD_SPAWN_SEP;
  const rows = await db.select({ callId: ghostCards.callId }).from(ghostCards)
    .where(and(
      eq(ghostCards.sessionId, sessionId), eq(ghostCards.ghostId, ghostId),
      sql`substr(${ghostCards.callId}, 1, length(${prefix})) = ${prefix}`,
      after ? gt(ghostCards.callId, after) : undefined,
    )).orderBy(asc(ghostCards.callId)).limit(Math.min(201, Math.max(1, limit)));
  return rows.map(row => row.callId);
}

export async function updateGhostCardHeight(
  callId: string,
  height: number,
  db: GhostCardDb = defaultDb(),
): Promise<void> {
  await prepareGhostCardHeightUpdate(callId, height, db);
}

export function prepareGhostCardHeightUpdate(callId: string, height: number, db: GhostCardDb) {
  return db.update(ghostCards).set({ height }).where(eq(ghostCards.callId, callId));
}

export async function reassignGhostCards(
  fromGhostId: string,
  toGhostId: string,
  db: GhostCardDb = defaultDb(),
): Promise<void> {
  await db.update(ghostCards).set({ ghostId: toGhostId }).where(eq(ghostCards.ghostId, fromGhostId));
}

export const RENAMED_BUILTIN_GHOSTS: ReadonlyArray<readonly [string, string]> = [
  ['cindy-mivo', 'xd-mivo'],
  ['cindy-feishu', 'xd-feishu'],
];

type DbClientInstance = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>['client'];
const reconciledBuiltinGhostCardClients = new WeakSet<DbClientInstance>();

export async function reconcileRenamedBuiltinGhostCards(userId: string): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || owner.userId !== userId) {
    throw new Error('Ghost card migration database owner is not ready');
  }
  if (reconciledBuiltinGhostCardClients.has(owner.client)) return;
  const assertCurrent = () => {
    if (getCurrentDbClientSnapshot() !== owner) {
      throw new Error('Ghost card migration database owner is not ready');
    }
  };
  assertCurrent();
  const db = owner.client.drizzle;
  for (const [fromId, toId] of RENAMED_BUILTIN_GHOSTS) {
    await reassignGhostCards(fromId, toId, db);
    assertCurrent();
  }
  reconciledBuiltinGhostCardClients.add(owner.client);
}

export async function pruneGhostCards(db: GhostCardDb = defaultDb()): Promise<number> {
  const [{ total }] = await db
    .select({ total: sql<number>`count(*)` })
    .from(ghostCards);
  const overflow = total - GHOST_CARDS_MAX_ROWS;
  if (overflow <= 0) return 0;
  const victims = await db
    .select({ callId: ghostCards.callId })
    .from(ghostCards)
    .orderBy(asc(ghostCards.updatedAt))
    .limit(overflow);
  if (victims.length === 0) return 0;
  await db.delete(ghostCards).where(
    inArray(
      ghostCards.callId,
      victims.map((v) => v.callId),
    ),
  );
  return victims.length;
}
