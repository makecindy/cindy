import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import {
  estimateNavRailEntryBytes,
  foldNavFoldEvents,
  NAV_INDEX_DEFAULT_PAGE_LIMIT,
  NAV_INDEX_MAX_PAGE_BYTES,
  NAV_INDEX_MAX_PAGE_LIMIT,
  projectNavIndexDbRow,
  type NavFoldEvent,
  type NavIndexCursor,
  type NavIndexPageOptions,
  type NavIndexPageResult,
} from '../../shared/messageNavIndex.js';

import { throwIpcError } from '../utils/ipcValidate.js';
import { getDbClient } from './client/current.js';
import type { DbClient } from './client/DbClient.js';
import { messages, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;
const DEFAULT_DB_BATCH_ROWS = 128;
const DEFAULT_DB_BATCH_BYTES = 512 * 1024;
const ENTRY_EXCERPT_HEADROOM_BYTES = 256;

export interface ReadSessionNavIndexRuntime {
  isCurrent?: () => boolean;
  yieldBatch?: () => Promise<void>;
  batchRows?: number;
  batchBytes?: number;
  maxPageBytes?: number;
}

export function parseNavIndexPageOptions(raw: unknown): NavIndexPageOptions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'options must be an object');
  }
  const input = raw as Record<string, unknown>;
  let limit: number | undefined;
  if (input.limit !== undefined) {
    if (
      typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > NAV_INDEX_MAX_PAGE_LIMIT
    ) {
      throwIpcError(
        'INVALID_PARAMS',
        `limit must be an integer between 1 and ${NAV_INDEX_MAX_PAGE_LIMIT}`,
      );
    }
    limit = input.limit;
  }

  let before: NavIndexCursor | null | undefined;
  if (input.before !== undefined) {
    if (input.before === null) {
      before = null;
    } else if (typeof input.before === 'object' && !Array.isArray(input.before)) {
      const rawCursor = input.before as Record<string, unknown>;
      if (typeof rawCursor.createdAt !== 'number' || !Number.isFinite(rawCursor.createdAt)) {
        throwIpcError('INVALID_PARAMS', 'before.createdAt must be a finite number');
      }
      if (
        typeof rawCursor.rowid !== 'number' ||
        !Number.isInteger(rawCursor.rowid) ||
        rawCursor.rowid < 1
      ) {
        throwIpcError('INVALID_PARAMS', 'before.rowid must be a positive integer');
      }
      before = { createdAt: rawCursor.createdAt, rowid: rawCursor.rowid };
    } else {
      throwIpcError('INVALID_PARAMS', 'before must be a cursor object or null');
    }
  }

  let clearedAtMs: number | null | undefined;
  if (input.clearedAtMs !== undefined) {
    if (input.clearedAtMs === null) {
      clearedAtMs = null;
    } else if (typeof input.clearedAtMs === 'number' && Number.isFinite(input.clearedAtMs)) {
      clearedAtMs = input.clearedAtMs;
    } else {
      throwIpcError('INVALID_PARAMS', 'clearedAtMs must be a finite number or null');
    }
  }

  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(clearedAtMs !== undefined ? { clearedAtMs } : {}),
  };
}

function defaultYieldBatch(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface MetaRow {
  rowid: number;
  createdAt: number;
  role: string;
  contentLen: number;
  metaLen: number;
}

function partitionMetaRowsByBytes(rows: readonly MetaRow[], maxChunkBytes: number): MetaRow[][] {
  const chunks: MetaRow[][] = [];
  let current: MetaRow[] = [];
  let currentBytes = 0;
  for (const row of rows) {
    const rowBytes = Math.max(0, Number(row.contentLen) || 0) + Math.max(0, Number(row.metaLen) || 0);
    if (current.length > 0 && currentBytes + rowBytes > maxChunkBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(row);
    currentBytes += rowBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function readSessionClearedAt(
  dbClient: DbClient,
  sessionId: string,
): Promise<{ exists: boolean; clearedAtMs: number | null }> {
  const [row] = await dbClient.drizzle
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row) return { exists: false, clearedAtMs: null };
  return { exists: true, clearedAtMs: row.clearedAt ?? null };
}

export async function readSessionNavIndex(
  sessionId: string,
  options: NavIndexPageOptions = {},
  dbClient: DbClient = getDbClient(),
  runtime?: ReadSessionNavIndexRuntime,
): Promise<NavIndexPageResult> {
  const limit = Math.min(
    NAV_INDEX_MAX_PAGE_LIMIT,
    Math.max(1, Math.floor(options.limit ?? NAV_INDEX_DEFAULT_PAGE_LIMIT)),
  );
  const batchRows = Math.max(1, Math.floor(runtime?.batchRows ?? DEFAULT_DB_BATCH_ROWS));
  const batchBytes = Math.max(1024, Math.floor(runtime?.batchBytes ?? DEFAULT_DB_BATCH_BYTES));
  const maxPageBytes = Math.max(1024, Math.floor(runtime?.maxPageBytes ?? NAV_INDEX_MAX_PAGE_BYTES));
  const yieldBatch = runtime?.yieldBatch ?? defaultYieldBatch;
  const isCurrent = runtime?.isCurrent;

  const db = dbClient.drizzle;
  const before = options.before ?? null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (isCurrent && !isCurrent()) {
      return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null };
    }
    const sessionState = await readSessionClearedAt(dbClient, sessionId);
    if (!sessionState.exists) {
      return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null };
    }
    const sessionClearedAtMs = sessionState.clearedAtMs;
    if (before && options.clearedAtMs !== undefined && options.clearedAtMs !== sessionClearedAtMs) {
      return {
        entries: [],
        hasMore: false,
        nextCursor: null,
        clearedAtMs: sessionClearedAtMs,
      };
    }

    const baseConds = [
      eq(messages.sessionId, sessionId),
      inArray(messages.role, ['user', 'assistant', 'ask_user']),
      isNull(messages.rewindAt),
      ...(sessionClearedAtMs !== null ? [gt(messages.createdAt, sessionClearedAtMs)] : []),
    ];

    let scanCursor: NavIndexCursor | null = before;
    const collectedRev: NavFoldEvent[] = [];
    const seenQueuedRequestIds = new Set<string>();
    const seenAskCardRequestIds = new Set<string>();
    let distinctPromptCount = 0;
    let estimatedPayloadBytes = 0;
    let oldestPromptCursor: NavIndexCursor | null = null;
    let stoppedAtCutoff = false;
    let reachedBeginning = false;
    let sawOlderPromptInBatch = false;
    let needsRestartForClear = false;
    let latestClearedAtMs = sessionClearedAtMs;
    let chunksProcessed = 0;

    while (true) {
      if (chunksProcessed > 0) {
        await yieldBatch();
        if (isCurrent && !isCurrent()) {
          return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: sessionClearedAtMs };
        }
        const liveState = await readSessionClearedAt(dbClient, sessionId);
        if (!liveState.exists) {
          return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null };
        }
        if (liveState.clearedAtMs !== sessionClearedAtMs) {
          latestClearedAtMs = liveState.clearedAtMs;
          needsRestartForClear = true;
          break;
        }
      }

      const cursorConds = scanCursor
        ? [
            or(
              lt(messages.createdAt, scanCursor.createdAt),
              and(eq(messages.createdAt, scanCursor.createdAt), lt(messageRowid, scanCursor.rowid)),
            ),
          ]
        : [];

      const metaRows = await db
        .select({
          rowid: messageRowid,
          createdAt: messages.createdAt,
          role: messages.role,
          contentLen: sql<number>`LENGTH(${messages.content})`,
          metaLen: sql<number>`LENGTH(COALESCE(${messages.agentMeta}, ''))`,
        })
        .from(messages)
        .where(and(...baseConds, ...cursorConds))
        .orderBy(desc(messages.createdAt), desc(messageRowid))
        .limit(batchRows);

      if (metaRows.length === 0) {
        reachedBeginning = true;
        break;
      }

      const chunks = partitionMetaRowsByBytes(metaRows, batchBytes);
      let processedMetaCount = 0;

      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
        if (chunkIndex > 0) {
          await yieldBatch();
          if (isCurrent && !isCurrent()) {
            return {
              entries: [],
              hasMore: false,
              nextCursor: null,
              clearedAtMs: sessionClearedAtMs,
            };
          }
          const liveState = await readSessionClearedAt(dbClient, sessionId);
          if (!liveState.exists) {
            return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null };
          }
          if (liveState.clearedAtMs !== sessionClearedAtMs) {
            latestClearedAtMs = liveState.clearedAtMs;
            needsRestartForClear = true;
            break;
          }
        }

        const chunk = chunks[chunkIndex];
        const chunkRowids = chunk.map((row) => row.rowid);
        const fullRows = await db
          .select({
            rowid: messageRowid,
            clientId: messages.clientId,
            role: messages.role,
            content: messages.content,
            agentMeta: messages.agentMeta,
            sessionId: messages.sessionId,
            createdAt: messages.createdAt,
          })
          .from(messages)
          .where(and(eq(messages.sessionId, sessionId), inArray(messageRowid, chunkRowids)))
          .orderBy(desc(messages.createdAt), desc(messageRowid));

        chunksProcessed += 1;

        for (let rowIndex = 0; rowIndex < fullRows.length; rowIndex++) {
          const row = fullRows[rowIndex];
          const event = projectNavIndexDbRow(row);
          if (!event) continue;

          collectedRev.push(event);

          if (event.kind === 'user' || event.kind === 'ask_user') {
            let countsAsDistinct = true;
            if (event.kind === 'user' && event.queuedRequestId) {
              if (seenQueuedRequestIds.has(event.queuedRequestId)) {
                countsAsDistinct = false;
              } else {
                seenQueuedRequestIds.add(event.queuedRequestId);
              }
            } else if (event.kind === 'ask_user' && event.requestId) {
              if (
                seenQueuedRequestIds.has(event.requestId) ||
                seenAskCardRequestIds.has(event.requestId)
              ) {
                countsAsDistinct = false;
              } else {
                seenAskCardRequestIds.add(event.requestId);
              }
            }

            if (countsAsDistinct) {
              distinctPromptCount += 1;
              estimatedPayloadBytes +=
                estimateNavRailEntryBytes(event.entry) + ENTRY_EXCERPT_HEADROOM_BYTES;
            }
            oldestPromptCursor = { createdAt: row.createdAt, rowid: row.rowid };

            if (
              distinctPromptCount >= limit ||
              (distinctPromptCount >= 1 && estimatedPayloadBytes >= maxPageBytes)
            ) {
              stoppedAtCutoff = true;
              const remainingInChunk = fullRows.slice(rowIndex + 1);
              const remainingMeta = metaRows.slice(processedMetaCount + chunk.length);
              sawOlderPromptInBatch =
                remainingInChunk.some((r) => r.role === 'user' || r.role === 'ask_user') ||
                remainingMeta.some((r) => r.role === 'user' || r.role === 'ask_user');
              break;
            }
          }
        }

        processedMetaCount += chunk.length;
        if (stoppedAtCutoff || needsRestartForClear) break;
      }

      if (needsRestartForClear) break;
      if (stoppedAtCutoff) break;
      if (metaRows.length < batchRows) {
        reachedBeginning = true;
        break;
      }
      const lastMeta = metaRows[metaRows.length - 1];
      scanCursor = { createdAt: lastMeta.createdAt, rowid: lastMeta.rowid };
    }

    if (needsRestartForClear) {
      if (!before && attempt === 0) continue;
      return {
        entries: [],
        hasMore: false,
        nextCursor: null,
        clearedAtMs: latestClearedAtMs,
      };
    }

    let hasMore = false;
    let nextCursor: NavIndexCursor | null = null;
    if (stoppedAtCutoff && oldestPromptCursor) {
      if (sawOlderPromptInBatch) {
        hasMore = true;
        nextCursor = oldestPromptCursor;
      } else if (!reachedBeginning) {
        const [olderPrompt] = await db
          .select({ rowid: messageRowid })
          .from(messages)
          .where(
            and(
              eq(messages.sessionId, sessionId),
              inArray(messages.role, ['user', 'ask_user']),
              isNull(messages.rewindAt),
              ...(sessionClearedAtMs !== null ? [gt(messages.createdAt, sessionClearedAtMs)] : []),
              or(
                lt(messages.createdAt, oldestPromptCursor.createdAt),
                and(
                  eq(messages.createdAt, oldestPromptCursor.createdAt),
                  lt(messageRowid, oldestPromptCursor.rowid),
                ),
              ),
            ),
          )
          .orderBy(desc(messages.createdAt), desc(messageRowid))
          .limit(1);
        if (olderPrompt) {
          hasMore = true;
          nextCursor = oldestPromptCursor;
        }
      }
    }

    if (chunksProcessed > 1) {
      const liveState = await readSessionClearedAt(dbClient, sessionId);
      if (!liveState.exists) {
        return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null };
      }
      if (liveState.clearedAtMs !== sessionClearedAtMs) {
        if (!before && attempt === 0) continue;
        return {
          entries: [],
          hasMore: false,
          nextCursor: null,
          clearedAtMs: liveState.clearedAtMs,
        };
      }
    }

    collectedRev.reverse();
    const entries = foldNavFoldEvents(collectedRev);
    return {
      entries,
      hasMore,
      nextCursor,
      clearedAtMs: sessionClearedAtMs,
    };
  }

  return { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null };
}
