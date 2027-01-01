import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { and, asc, desc, eq, exists, inArray, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { getDbClient } from '../localDb/client/current';
import * as schema from '../localDb/schema';
import { mediaBlobs, mediaInvocations, mediaRefs } from '../localDb/schema';

export type LedgerDb = BetterSQLite3Database<typeof schema>;

function defaultDb(): LedgerDb {
  return getDbClient().drizzle;
}

const sessionMediaRefLocks = new WeakMap<LedgerDb, Map<string, Promise<void>>>();
export async function withSessionMediaRefLock<T>(
  db: LedgerDb,
  sessionId: string,
  perform: () => Promise<T>,
): Promise<T> {
  let locks = sessionMediaRefLocks.get(db);
  if (!locks) {
    locks = new Map();
    sessionMediaRefLocks.set(db, locks);
  }
  const previous = locks.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(sessionId, next);
  try {
    await previous;
    return await perform();
  } finally {
    release();
    if (locks.get(sessionId) === next) locks.delete(sessionId);
  }
}

const ghostOwnedRefKinds = [
  'ghost-gallery', 'ghost-grant', 'ghost-tool-grant', 'ghost-deposit',
] as const;

export async function relocateGhostMediaRefs(
  fromId: string,
  toId: string,
  db: LedgerDb = defaultDb(),
): Promise<void> {
  if (fromId === toId) return;
  const ownedOrigin = and(eq(mediaRefs.originKind, 'ghost'), eq(mediaRefs.originId, fromId));
  const ownedRef = and(inArray(mediaRefs.refKind, ghostOwnedRefKinds), eq(mediaRefs.refId, fromId));
  await db.update(mediaRefs).set({
    originId: sql`case when ${ownedOrigin} then ${toId} else ${mediaRefs.originId} end`,
    refId: sql`case when ${ownedRef} then ${toId} else ${mediaRefs.refId} end`,
  }).where(or(ownedOrigin, ownedRef)).run();
}

export async function sessionCanRead(hash: string, sessionId: string, db: LedgerDb = defaultDb()): Promise<boolean> {
  const rows = await db.select({ one: sql`1` }).from(mediaRefs).where(and(
    eq(mediaRefs.hash, hash),
    or(eq(mediaRefs.originSessionId, sessionId),
      and(eq(mediaRefs.refKind, 'session-attachment'), eq(mediaRefs.refId, sessionId))),
  )).limit(1).all();
  return rows.length > 0;
}

export type MediaRefKind =
  | 'message'
  | 'session-attachment'
  | 'im-inbox'
  | 'ghost-gallery'
  | 'ghost-grant'
  | 'ghost-tool-grant'
  | 'ghost-deposit'
  | 'import'
  | 'integration-cache'
  | 'profile-avatar'
  | 'bot-avatar'
  | 'bot-group-attachment';
export type MediaOriginKind = 'ghost' | 'tool' | 'user' | 'integration';

export interface RecordBlobParams {
  hash: string;
  ext: string;
  mimeType: string;
  bytes: number;
  isCache?: boolean;
}

export interface AddRefParams {
  id?: string;
  hash: string;
  refKind: MediaRefKind;
  refId: string;
  originSessionId?: string;
  originKind?: MediaOriginKind;
  originId?: string;
  label?: string;
}

export async function recordBlob(
  params: RecordBlobParams,
  db: LedgerDb = defaultDb(),
): Promise<void> {
  const now = Date.now();
  const isCache = params.isCache ?? false;
  await db
    .insert(mediaBlobs)
    .values({
      hash: params.hash,
      ext: params.ext,
      mimeType: params.mimeType,
      bytes: params.bytes,
      isCache,
      createdAt: now,
      lastAccessAt: now,
    })
    .onConflictDoUpdate({
      target: mediaBlobs.hash,
      set: isCache ? { lastAccessAt: now } : { lastAccessAt: now, isCache: false },
    })
    .run();
}

export async function pinBlob(hash: string, db: LedgerDb = defaultDb()): Promise<void> {
  await db
    .update(mediaBlobs)
    .set({ isCache: false })
    .where(and(eq(mediaBlobs.hash, hash), eq(mediaBlobs.isCache, true)))
    .run();
}

function buildRefRow(params: AddRefParams) {
  if (params.refKind === 'message' && !params.originSessionId) {
    throw new Error('cindy-media: message ref requires originSessionId');
  }
  return {
    id: params.id ?? randomUUID(),
    hash: params.hash,
    refKind: params.refKind,
    refId: params.refId,
    originSessionId: params.originSessionId ?? null,
    originKind: params.originKind ?? null,
    originId: params.originId ?? null,
    label: params.label ?? null,
    createdAt: Date.now(),
  };
}

export async function addRef(params: AddRefParams, db: LedgerDb = defaultDb()): Promise<string> {
  const row = buildRefRow(params);
  await db.insert(mediaRefs).values(row).run();
  return row.id;
}

export function commitSessionAttachmentBlobSync(
  params: { hash: string; ext: string; sessionId: string; originKind: MediaOriginKind },
  handle: Database.Database,
): boolean {
  const db = drizzle(handle, { schema });
  const key = and(eq(mediaBlobs.hash, params.hash), eq(mediaBlobs.ext, params.ext));
  if (!db.select({ hash: mediaBlobs.hash }).from(mediaBlobs).where(key).get()) return false;
  db.update(mediaBlobs).set({ isCache: false }).where(and(key, eq(mediaBlobs.isCache, true))).run();
  if (
    !db
      .select({ one: sql`1` })
      .from(mediaRefs)
      .where(
        and(
          eq(mediaRefs.hash, params.hash),
          eq(mediaRefs.refKind, 'session-attachment'),
          eq(mediaRefs.refId, params.sessionId),
        ),
      )
      .limit(1)
      .get()
  ) {
    db.insert(mediaRefs)
      .values(
        buildRefRow({
          hash: params.hash,
          refKind: 'session-attachment',
          refId: params.sessionId,
          originSessionId: params.sessionId,
          originKind: params.originKind,
        }),
      )
      .run();
  }
  return true;
}

export async function removeRefById(id: string, db: LedgerDb = defaultDb()): Promise<number> {
  const result = await db.delete(mediaRefs).where(eq(mediaRefs.id, id)).run();
  return result.changes;
}

export async function getIntegrationCacheHash(
  cacheKey: string,
  db: LedgerDb = defaultDb(),
): Promise<string | null> {
  const rows = await db
    .select({ hash: mediaRefs.hash })
    .from(mediaRefs)
    .where(and(eq(mediaRefs.refKind, 'integration-cache'), eq(mediaRefs.refId, cacheKey)))
    .orderBy(desc(mediaRefs.createdAt))
    .limit(1)
    .all();
  return rows[0]?.hash ?? null;
}

export async function hasRef(
  params: {
    hash: string;
    refKind: MediaRefKind;
    refId: string;
    originKind?: MediaOriginKind;
  },
  db: LedgerDb = defaultDb(),
): Promise<boolean> {
  const predicates = [
    eq(mediaRefs.hash, params.hash),
    eq(mediaRefs.refKind, params.refKind),
    eq(mediaRefs.refId, params.refId),
  ];
  if (params.originKind !== undefined) {
    predicates.push(eq(mediaRefs.originKind, params.originKind));
  }
  const rows = await db
    .select({ one: sql`1` })
    .from(mediaRefs)
    .where(and(...predicates))
    .limit(1)
    .all();
  return rows.length > 0;
}

export async function hasGhostToolGrant(
  params: { hash: string; ghostId: string },
  db: LedgerDb = defaultDb(),
): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(mediaRefs)
    .where(
      and(
        eq(mediaRefs.hash, params.hash),
        eq(mediaRefs.refId, params.ghostId),
        eq(mediaRefs.originKind, 'tool'),
        or(eq(mediaRefs.refKind, 'ghost-tool-grant'), eq(mediaRefs.refKind, 'ghost-grant')),
      ),
    )
    .limit(1)
    .all();
  return rows.length > 0;
}

function sessionOwnedRefCondition(sessionId: string) {
  return or(
    and(
      eq(mediaRefs.refKind, 'session-attachment'),
      or(eq(mediaRefs.refId, sessionId), eq(mediaRefs.originSessionId, sessionId)),
    ),
    and(eq(mediaRefs.refKind, 'import'), eq(mediaRefs.refId, sessionId)),
    and(eq(mediaRefs.refKind, 'message'), eq(mediaRefs.originSessionId, sessionId)),
  );
}

export async function removeSessionRefs(
  sessionId: string,
  db: LedgerDb = defaultDb(),
): Promise<number> {
  const result = await db.delete(mediaRefs).where(sessionOwnedRefCondition(sessionId)).run();
  return result.changes;
}

export async function removeSessionRefsIfDeleted(
  sessionId: string,
  db: LedgerDb = defaultDb(),
): Promise<number> {
  const deletedSession = db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.status, 'deleted')));
  const result = await db
    .delete(mediaRefs)
    .where(and(sessionOwnedRefCondition(sessionId), exists(deletedSession)))
    .run();
  return result.changes;
}

export async function removeRefsExceptHash(
  params: { refKind: MediaRefKind; refId: string; keepHash: string },
  db: LedgerDb = defaultDb(),
): Promise<number> {
  const result = await db
    .delete(mediaRefs)
    .where(
      and(
        eq(mediaRefs.refKind, params.refKind),
        eq(mediaRefs.refId, params.refId),
        ne(mediaRefs.hash, params.keepHash),
      ),
    )
    .run();
  return result.changes;
}

export async function removeRefsExceptHashes(
  params: { refKind: MediaRefKind; refId: string; keepHashes: readonly string[] },
  db: LedgerDb = defaultDb(),
): Promise<number> {
  const keep = [...new Set(params.keepHashes)];
  const where = [eq(mediaRefs.refKind, params.refKind), eq(mediaRefs.refId, params.refId)];
  if (keep.length > 0) where.push(notInArray(mediaRefs.hash, keep));
  const result = await db.delete(mediaRefs).where(and(...where)).run();
  return result.changes;
}

export async function removeRefs(
  params: { refKind: MediaRefKind; refId: string },
  db: LedgerDb = defaultDb(),
): Promise<number> {
  return (await deleteRefRows(params, db)).changes;
}

export function removeRefsInProcess(params: { refKind: MediaRefKind; refId: string }, db: LedgerDb): number {
  return deleteRefRows(params, db).changes;
}

function deleteRefRows(params: { refKind: MediaRefKind; refId: string }, db: LedgerDb) {
  return db
    .delete(mediaRefs)
    .where(and(eq(mediaRefs.refKind, params.refKind), eq(mediaRefs.refId, params.refId)))
    .run();
}

export async function removeSessionAttachmentRefIfUnreferencedByLiveMessage(
  params: { sessionId: string; hash: string; visibleOnly?: boolean },
  db: LedgerDb = defaultDb(),
): Promise<number> {
  if (!/^[0-9a-f]{64}$/.test(params.hash)) return 0;
  return withSessionMediaRefLock(db, params.sessionId, async () => {
    const result = await db
      .delete(mediaRefs)
      .where(
        and(
          eq(mediaRefs.refKind, 'session-attachment'),
          eq(mediaRefs.refId, params.sessionId),
          eq(mediaRefs.hash, params.hash),
          sql`NOT EXISTS (
            SELECT 1
              FROM messages
             WHERE messages.session_id = ${params.sessionId}
               AND messages.rewind_at IS NULL
               AND messages.content LIKE ${`%${params.hash}%`}
               ${params.visibleOnly ? sql`AND messages.role != 'message_tombstone'
                 AND EXISTS (SELECT 1 FROM sessions
                   WHERE sessions.id = messages.session_id AND sessions.status != 'deleted'
                     AND (sessions.cleared_at IS NULL OR messages.created_at > sessions.cleared_at))` : sql``}
          )`,
        ),
      )
      .run();
    return result.changes;
  });
}

export async function ghostCanRead(
  hash: string,
  ghostId: string,
  db: LedgerDb = defaultDb(),
): Promise<boolean> {
  const row = await db
    .select({ one: sql`1` })
    .from(mediaRefs)
    .where(
      and(
        eq(mediaRefs.hash, hash),
        or(
          and(eq(mediaRefs.originKind, 'ghost'), eq(mediaRefs.originId, ghostId)),
          and(eq(mediaRefs.refKind, 'ghost-gallery'), eq(mediaRefs.refId, ghostId)),
          and(eq(mediaRefs.refKind, 'ghost-grant'), eq(mediaRefs.refId, ghostId)),
          and(eq(mediaRefs.refKind, 'ghost-tool-grant'), eq(mediaRefs.refId, ghostId)),
          and(eq(mediaRefs.refKind, 'ghost-deposit'), eq(mediaRefs.refId, ghostId)),
        ),
      ),
    )
    .limit(1)
    .all();
  return row.length > 0;
}

export async function ghostDepositUsageBytes(
  ghostId: string,
  db: LedgerDb = defaultDb(),
): Promise<number> {
  const rows = await db
    .select({ bytes: sql<number>`COALESCE(SUM(${mediaBlobs.bytes}), 0)` })
    .from(mediaBlobs)
    .where(
      sql`EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash} AND ${mediaRefs.refKind} = 'ghost-deposit' AND ${mediaRefs.refId} = ${ghostId})`,
    )
    .all();
  return rows[0]?.bytes ?? 0;
}

export async function removeGhostDepositRef(
  params: { hash: string; ghostId: string },
  db: LedgerDb = defaultDb(),
): Promise<boolean> {
  const result = await db
    .delete(mediaRefs)
    .where(
      and(
        eq(mediaRefs.hash, params.hash),
        eq(mediaRefs.refKind, 'ghost-deposit'),
        eq(mediaRefs.refId, params.ghostId),
      ),
    )
    .run();
  return result.changes > 0;
}

export async function hasNonCacheBlob(hash: string, db: LedgerDb = defaultDb()): Promise<boolean> {
  const rows = await db.select({ hash: mediaBlobs.hash }).from(mediaBlobs)
    .where(and(eq(mediaBlobs.hash, hash), eq(mediaBlobs.isCache, false))).limit(1).all();
  return rows.length > 0;
}

export async function getBlobInfo(
  hash: string,
  db: LedgerDb = defaultDb(),
): Promise<{ ext: string; mimeType: string; bytes: number } | null> {
  const rows = await db
    .select({ ext: mediaBlobs.ext, mimeType: mediaBlobs.mimeType, bytes: mediaBlobs.bytes })
    .from(mediaBlobs)
    .where(eq(mediaBlobs.hash, hash))
    .limit(1)
    .all();
  return rows[0] ?? null;
}

function noRefsExist() {
  return sql`NOT EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash})`;
}

const PENDING_BLOB_RECEIPT_PREFIX = '{"xdt_image_urls":["cindy-media://blobs/';
const PENDING_BLOB_HASH_RE = /\bcindy-media:\/\/blobs\/([0-9a-f]{64})\./g;

const mediaInvocationsTablePresent = new WeakSet<LedgerDb>();

async function hasMediaInvocationsTable(db: LedgerDb): Promise<boolean> {
  if (mediaInvocationsTablePresent.has(db)) return true;
  const rows = await db
    .select({ name: sql<string>`name` })
    .from(sql`sqlite_master`)
    .where(sql`type = 'table' AND name = 'media_invocations'`)
    .limit(1)
    .all();
  if (rows.length > 0) {
    mediaInvocationsTablePresent.add(db);
    return true;
  }
  return false;
}

async function pendingInvocationReceiptHashes(db: LedgerDb): Promise<Set<string>> {
  if (!(await hasMediaInvocationsTable(db))) return new Set();
  const rows = await db
    .select({ responseJson: mediaInvocations.responseJson })
    .from(mediaInvocations)
    .where(
      and(
        eq(mediaInvocations.state, 'pending'),
        sql`substr(${mediaInvocations.responseJson}, 1, ${PENDING_BLOB_RECEIPT_PREFIX.length}) = ${PENDING_BLOB_RECEIPT_PREFIX}`,
      ),
    )
    .all();
  const protectedHashes = new Set<string>();
  for (const row of rows) {
    if (!row.responseJson) continue;
    for (const match of row.responseJson.matchAll(PENDING_BLOB_HASH_RE)) {
      protectedHashes.add(match[1]);
    }
  }
  return protectedHashes;
}

function noPendingInvocationReceipt() {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${mediaInvocations}
    WHERE ${mediaInvocations.state} = 'pending'
      AND substr(${mediaInvocations.responseJson}, 1, ${PENDING_BLOB_RECEIPT_PREFIX.length}) = ${PENDING_BLOB_RECEIPT_PREFIX}
      AND instr(${mediaInvocations.responseJson}, 'cindy-media://blobs/' || ${mediaBlobs.hash} || '.') > 0
  )`;
}

async function unreferencedBlobCondition(db: LedgerDb) {
  return (await hasMediaInvocationsTable(db))
    ? and(noRefsExist(), noPendingInvocationReceipt())
    : noRefsExist();
}

export interface ZeroRefBlobRow {
  hash: string;
  ext: string;
  bytes: number;
  isCache: boolean;
  createdAt: number;
  lastAccessAt: number;
}

export async function listZeroRefBlobs(
  cutoffMs: number,
  db: LedgerDb = defaultDb(),
): Promise<ZeroRefBlobRow[]> {
  const [rows, protectedHashes] = await Promise.all([
    db
      .select({
        hash: mediaBlobs.hash,
        ext: mediaBlobs.ext,
        bytes: mediaBlobs.bytes,
        isCache: mediaBlobs.isCache,
        createdAt: mediaBlobs.createdAt,
        lastAccessAt: mediaBlobs.lastAccessAt,
      })
      .from(mediaBlobs)
      .where(
        and(lt(mediaBlobs.createdAt, cutoffMs), lt(mediaBlobs.lastAccessAt, cutoffMs), noRefsExist()),
      )
      .all(),
    pendingInvocationReceiptHashes(db),
  ]);
  return protectedHashes.size === 0 ? rows : rows.filter((row) => !protectedHashes.has(row.hash));
}

export interface MediaStorageStats {
  totalCount: number;
  totalBytes: number;
  cacheCount: number;
  cacheBytes: number;
}

export async function getStorageStats(db: LedgerDb = defaultDb()): Promise<MediaStorageStats> {
  const rows = await db
    .select({
      isCache: mediaBlobs.isCache,
      count: sql<number>`COUNT(*)`,
      bytes: sql<number>`COALESCE(SUM(${mediaBlobs.bytes}), 0)`,
    })
    .from(mediaBlobs)
    .groupBy(mediaBlobs.isCache)
    .all();
  const stats: MediaStorageStats = { totalCount: 0, totalBytes: 0, cacheCount: 0, cacheBytes: 0 };
  for (const row of rows) {
    stats.totalCount += row.count;
    stats.totalBytes += row.bytes;
    if (row.isCache) {
      stats.cacheCount += row.count;
      stats.cacheBytes += row.bytes;
    }
  }
  return stats;
}

export interface CacheBlobRow {
  hash: string;
  ext: string;
  bytes: number;
  lastAccessAt: number;
}

export async function getIntegrationCacheBytes(integration: string, db: LedgerDb = defaultDb()): Promise<number> {
  const [row] = await db.select({ bytes: sql<number>`COALESCE(SUM(${mediaBlobs.bytes}), 0)` })
    .from(mediaBlobs).where(and(eq(mediaBlobs.isCache, true), sql`EXISTS (
      SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
      AND ${mediaRefs.refKind} = 'integration-cache' AND ${mediaRefs.originId} = ${integration}
    )`)).all();
  return row.bytes;
}

export async function listCacheBlobsByLru(db: LedgerDb = defaultDb(), integration?: string): Promise<CacheBlobRow[]> {
  const hasOtherRefs = sql`EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
    AND (${mediaRefs.refKind} <> 'integration-cache' OR ${mediaRefs.originId} IS NULL OR ${mediaRefs.originId} <> ${integration ?? ''}))`;
  const unlinkShared = integration === 'remote-media';
  return await db
    .select({
      hash: mediaBlobs.hash,
      ext: mediaBlobs.ext,
      bytes: unlinkShared ? sql<number>`CASE WHEN ${hasOtherRefs} THEN 0 ELSE ${mediaBlobs.bytes} END` : mediaBlobs.bytes,
      lastAccessAt: mediaBlobs.lastAccessAt,
    })
    .from(mediaBlobs)
    .where(and(eq(mediaBlobs.isCache, true), integration ? sql`EXISTS (
      SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
      AND ${mediaRefs.refKind} = 'integration-cache' AND ${mediaRefs.originId} = ${integration}
    ) ${unlinkShared ? sql`` : sql`AND NOT ${hasOtherRefs}`}`
      : sql`NOT EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
        AND ${mediaRefs.refKind} = 'integration-cache' AND ${mediaRefs.originId} = 'remote-media')`))
    .orderBy(asc(mediaBlobs.lastAccessAt))
    .all();
}

export async function removeIntegrationCacheRefs(
  hash: string,
  integration: string,
  db: LedgerDb = defaultDb(),
): Promise<void> {
  await db.delete(mediaRefs).where(and(
    eq(mediaRefs.hash, hash), eq(mediaRefs.refKind, 'integration-cache'), eq(mediaRefs.originId, integration),
    sql`EXISTS (SELECT 1 FROM ${mediaBlobs} WHERE ${mediaBlobs.hash} = ${mediaRefs.hash} AND ${mediaBlobs.isCache} = 1)`,
  )).run();
}

export async function deleteZeroRefBlobRecord(
  hash: string,
  cutoffMs: number,
  db: LedgerDb = defaultDb(),
): Promise<boolean> {
  const unreferenced = await unreferencedBlobCondition(db);
  const result = await db
    .delete(mediaBlobs)
    .where(
      and(
        eq(mediaBlobs.hash, hash),
        lt(mediaBlobs.createdAt, cutoffMs),
        lt(mediaBlobs.lastAccessAt, cutoffMs),
        unreferenced,
      ),
    )
    .run();
  return result.changes > 0;
}

export async function deleteCacheBlobRecord(
  hash: string,
  db: LedgerDb = defaultDb(),
  integration?: string,
): Promise<boolean> {
  const result = await db
    .delete(mediaBlobs)
    .where(
      and(
        eq(mediaBlobs.hash, hash),
        eq(mediaBlobs.isCache, true),
        sql`NOT EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash} AND ${mediaRefs.refKind} <> 'integration-cache')`,
        integration ? sql`NOT EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
          AND (${mediaRefs.originId} IS NULL OR ${mediaRefs.originId} <> ${integration}))`
          : sql`NOT EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
            AND ${mediaRefs.refKind} = 'integration-cache' AND ${mediaRefs.originId} = 'remote-media')`,
        integration ? sql`EXISTS (SELECT 1 FROM ${mediaRefs} WHERE ${mediaRefs.hash} = ${mediaBlobs.hash}
          AND ${mediaRefs.originId} = ${integration})` : undefined,
      ),
    )
    .run();
  return result.changes > 0;
}

export async function listAllBlobRecords(
  db: LedgerDb = defaultDb(),
): Promise<Array<{ hash: string; ext: string; bytes: number }>> {
  return await db
    .select({ hash: mediaBlobs.hash, ext: mediaBlobs.ext, bytes: mediaBlobs.bytes })
    .from(mediaBlobs)
    .all();
}

export interface GhostGalleryItem {
  hash: string;
  ext: string;
  label: string | null;
  createdAt: number;
}

export async function listGhostGallery(
  ghostId: string,
  db: LedgerDb = defaultDb(),
  limit = 200,
): Promise<GhostGalleryItem[]> {
  const rows = await db
    .select({
      hash: mediaRefs.hash,
      ext: mediaBlobs.ext,
      label: mediaRefs.label,
      createdAt: mediaRefs.createdAt,
    })
    .from(mediaRefs)
    .innerJoin(mediaBlobs, eq(mediaRefs.hash, mediaBlobs.hash))
    .where(and(eq(mediaRefs.refKind, 'ghost-gallery'), eq(mediaRefs.refId, ghostId)))
    .orderBy(desc(mediaRefs.createdAt))
    .limit(limit)
    .all();
  return rows;
}

export async function touchBlob(hash: string, db?: LedgerDb): Promise<void> {
  try {
    await (db ?? defaultDb())
      .update(mediaBlobs)
      .set({ lastAccessAt: Date.now() })
      .where(eq(mediaBlobs.hash, hash))
      .run();
  } catch {
  }
}
