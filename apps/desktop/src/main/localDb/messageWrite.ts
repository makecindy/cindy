import { createId } from '@paralleldrive/cuid2';
import { and, eq, gt, isNull, ne, or } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import { dbTransportLateReply, isDbTransportOutcomeUnknown, type DbLateReply } from './client/DbTransport.js';
import type { MessageInsertArgs, MessagePublicationGuard } from './client/tx/types.js';
import { messages, sessions } from './schema.js';
import { messageCreateToRow } from './mapper.js';
import { createLogger } from '../logger.js';
import { trackShownCardWrite } from '../git-context/shownCards.js';
import type { MessageRole, AgentMeta } from '../../renderer/lib/ccAgent.types.js';

type MessageRow = typeof messages.$inferSelect;

const log = createLogger('localDb/messageWrite');
const MAX_UNCONFIRMED_WRITES = 128;
const DATABASE_CODE_RE = /^(?:SQLITE|DB)_[A-Z_]{1,60}$/;
const unconfirmedWrites = new WeakMap<DbClient, Map<string, DbLateReply | undefined>>();

export interface MessageWriteBody {
  clientId: string;
  role: MessageRole;
  content: unknown;
  toolUseId?: string;
  agentMeta?: AgentMeta | null;
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp' | null;
  createdAt?: number;
}
export interface MessageWriteOptions {
  expectedClearBoundaryMs?: number | null;
  beforePublish?: () => Promise<void>;
  onPublished?: () => void;
  publicationGuard?: MessagePublicationGuard;
  requireNoUserMessage?: boolean;
  assertCommit?: () => void;
  onLateCommit?: (row: MessageRow) => Promise<unknown>;
  acceptInboxInput?: boolean;
}

export async function readVisibleMessage(dbClient: DbClient, rowId: string): Promise<MessageRow | undefined> {
  const [found] = await dbClient.drizzle
    .select({ row: messages })
    .from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(
      eq(messages.id, rowId),
      isNull(messages.rewindAt),
      ne(sessions.status, 'deleted'),
      or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
    ))
    .limit(1);
  return found?.row;
}

function diagnosticCode(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && DATABASE_CODE_RE.test(code) ? code : 'UNKNOWN';
}

function warnUnconfirmedWrite(stage: 'read-back' | 'late-read' | 'late-publish', rowId: string, error: unknown): void {
  log.warn('unconfirmed message write step failed', { stage, rowId, code: diagnosticCode(error) });
}

function claimUnconfirmedWrite(dbClient: DbClient, rowId: string): boolean {
  const writes = unconfirmedWrites.get(dbClient);
  const lateReply = writes?.get(rowId);
  if (!writes?.delete(rowId)) return false;
  lateReply?.release();
  return true;
}

async function resolveStoredMessage(
  dbClient: DbClient,
  stored: MessageRow,
  attemptId?: string,
): Promise<{ row: MessageRow; created: boolean }> {
  if (stored.id !== attemptId && !unconfirmedWrites.get(dbClient)?.has(stored.id)) {
    return { row: stored, created: false };
  }
  const visible = await readVisibleMessage(dbClient, stored.id);
  const claimed = stored.id === attemptId || claimUnconfirmedWrite(dbClient, stored.id);
  return claimed && visible ? { row: visible, created: true } : { row: stored, created: false };
}

async function publishLateCommit(
  dbClient: DbClient,
  rowId: string,
  onLateCommit: NonNullable<MessageWriteOptions['onLateCommit']>,
): Promise<void> {
  if (!unconfirmedWrites.get(dbClient)?.has(rowId)) return;
  const readLate = async (): Promise<MessageRow | undefined> => {
    try {
      return await readVisibleMessage(dbClient, rowId);
    } catch (error) {
      warnUnconfirmedWrite('late-read', rowId, error);
      throw error;
    }
  };
  let row: MessageRow | undefined;
  try {
    row = await readLate().catch(readLate);
  } catch {
    return;
  }
  if (!claimUnconfirmedWrite(dbClient, rowId) || !row) return;
  try {
    await onLateCommit(row);
  } catch (error) {
    warnUnconfirmedWrite('late-publish', rowId, error);
  }
}

function trackUnconfirmedWrite(
  dbClient: DbClient,
  rowId: string,
  error: unknown,
  onLateCommit: MessageWriteOptions['onLateCommit'],
): void {
  let writes = unconfirmedWrites.get(dbClient);
  if (!writes) unconfirmedWrites.set(dbClient, (writes = new Map()));
  if (writes.size >= MAX_UNCONFIRMED_WRITES) {
    const [oldest] = writes.keys();
    claimUnconfirmedWrite(dbClient, oldest);
    log.warn('unconfirmed message writes reached cap; dropping oldest', { cap: MAX_UNCONFIRMED_WRITES });
  }
  const lateReply = dbTransportLateReply(error);
  writes.set(rowId, lateReply);
  if (!onLateCommit) {
    lateReply?.release();
    return;
  }
  const publish = (): void => { void publishLateCommit(dbClient, rowId, onLateCommit); };
  if (lateReply) lateReply.listen(publish);
  else publish();
}

export function writeMessageRow(
  dbClient: DbClient,
  sessionId: string,
  body: MessageWriteBody,
  opts?: MessageWriteOptions,
): Promise<{ row: MessageRow; created: boolean }> {
  const write = () => insertMessageRow(dbClient, sessionId, body, opts);
  return body.role === 'tool_result'
    ? trackShownCardWrite(dbClient, { sessionId, clientId: body.clientId, content: body.content }, write)
    : write();
}

async function insertMessageRow(
  dbClient: DbClient,
  sessionId: string,
  body: MessageWriteBody,
  opts?: MessageWriteOptions,
): Promise<{ row: MessageRow; created: boolean }> {
  const db = dbClient.drizzle;
  const guarded =
    opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'expectedClearBoundaryMs');
  const expected = guarded ? opts?.expectedClearBoundaryMs : undefined;
  if (
    guarded &&
    expected !== null &&
    (typeof expected !== 'number' || !Number.isFinite(expected) || expected < 0)
  ) {
    throw new Error('expectedClearBoundaryMs must be null or a non-negative finite number');
  }

  if (!guarded) {
    const existing = await db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
      .limit(1);
    if (existing.length > 0) return resolveStoredMessage(dbClient, existing[0]);
  }

  if (guarded && opts?.beforePublish)
    throw new Error('Publication guard cannot be combined with optimistic input');
  const publicationGuard = opts?.publicationGuard;
  if (publicationGuard && !opts?.beforePublish)
    throw new Error('Session publication guard requires a staged message');
  const id = createId();
  const now = Date.now();
  const visibleCreatedAt =
    guarded && expected !== null && expected !== undefined
      ? Math.max(body.createdAt ?? now, expected + 1)
      : (body.createdAt ?? now);
  const insertRow = messageCreateToRow(id, sessionId, body, visibleCreatedAt);
  const insertArgs = {
    id: insertRow.id,
    clientId: insertRow.clientId,
    sessionId,
    role: insertRow.role,
    content: insertRow.content,
    toolUseId: insertRow.toolUseId ?? null,
    agentMeta: insertRow.agentMeta ?? null,
    agentKind: insertRow.agentKind ?? null,
    createdAt: insertRow.createdAt,
    guarded,
    expectedClearBoundaryMs: guarded ? (expected ?? null) : undefined,
    ...(opts?.requireNoUserMessage ? { requireNoUserMessage: true } : {}),
    ...(opts?.acceptInboxInput ? { acceptInboxInput: true } : {}),
  };
  opts?.assertCommit?.();
  try {
    const insert: MessageInsertArgs = {
      ...insertArgs,
      ...(opts?.beforePublish ? { publication: 'stage' as const } : {}),
    };
    const inserted = opts?.assertCommit
      ? await dbClient.tx('message.insert', insert, undefined, opts.assertCommit)
      : await dbClient.tx('message.insert', insert);
    if (opts?.beforePublish) {
      await opts.beforePublish();
      try {
        const published = await dbClient.tx('message.insert', {
          ...insertArgs,
          publication: 'publish',
          ...(publicationGuard ? { publicationGuard } : {}),
        });
        if (published.changes !== 1) throw new Error('Message publication lost its pending row');
      } catch (error) {
        const [committed] = await db
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.id, id),
              eq(messages.sessionId, sessionId),
              eq(messages.clientId, body.clientId),
            ),
          )
          .limit(1);
        if (
          !committed ||
          committed.role !== insertArgs.role ||
          committed.content !== insertArgs.content ||
          committed.toolUseId !== insertArgs.toolUseId ||
          committed.agentMeta !== insertArgs.agentMeta ||
          committed.agentKind !== insertArgs.agentKind ||
          committed.createdAt !== insertArgs.createdAt ||
          committed.rewindAt !== null
        )
          throw error;
      }
      try {
        if (publicationGuard) {
          const [current] = await db
            .select({ status: sessions.status, sdkSessionId: sessions.sdkSessionId, clearedAt: sessions.clearedAt })
            .from(sessions)
            .where(eq(sessions.id, sessionId))
            .limit(1);
          if (!current || current.status === 'deleted' || current.status === 'archived'
            || current.sdkSessionId !== publicationGuard.sdkSessionId
            || current.clearedAt !== publicationGuard.clearedAt) {
            throw new Error('Session changed during message publication');
          }
        }
        if (!opts.onPublished) await opts.beforePublish();
      } catch (error) {
        await dbClient.tx('message.insert', { ...insertArgs, publication: 'rollback' });
        throw error;
      }
      opts.onPublished?.();
    }
    if (guarded && inserted.changes === 0) {
      const [existingAfterGuard] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
        .limit(1);
      const [sessionAfterGuard] = await db
        .select({ clearedAt: sessions.clearedAt })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const actual = sessionAfterGuard?.clearedAt ?? null;
      if (
        existingAfterGuard &&
        actual === expected &&
        existingAfterGuard.rewindAt === null &&
        (expected === null || existingAfterGuard.createdAt > expected)
      ) {
        return await resolveStoredMessage(dbClient, existingAfterGuard);
      }
      if (actual !== expected) {
        throw Object.assign(
          new Error(
            `REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=${expected ?? 'null'}; currentClearBoundaryMs=${actual ?? 'null'}`,
          ),
          { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' },
        );
      }
      throw new Error('Message insert skipped without a clear-boundary change');
    }
  } catch (err) {
    if (opts?.beforePublish) {
      await dbClient.tx('message.insert', { ...insertArgs, publication: 'discard' });
      throw err;
    }
    let actual = expected;
    let unconfirmed = false;
    try {
      const [stored] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
        .limit(1);
      if (guarded) {
        const [sessionAfterError] = await db
          .select({ clearedAt: sessions.clearedAt })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        actual = sessionAfterError?.clearedAt ?? null;
      }
      if (
        stored &&
        (!guarded ||
          (actual === expected &&
            stored.rewindAt === null &&
            (expected === null || expected === undefined || stored.createdAt > expected)))
      ) {
        return await resolveStoredMessage(dbClient, stored, id);
      }
    } catch (readBackError) {
      if (!isDbTransportOutcomeUnknown(err)) throw readBackError;
      unconfirmed = true;
      warnUnconfirmedWrite('read-back', id, readBackError);
      trackUnconfirmedWrite(dbClient, id, err, opts?.onLateCommit);
      throw err;
    } finally {
      if (!unconfirmed) dbTransportLateReply(err)?.release();
    }
    if (actual !== expected) {
      throw Object.assign(
        new Error(
          `REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=${expected ?? 'null'}; currentClearBoundaryMs=${actual ?? 'null'}`,
        ),
        { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' },
      );
    }
    throw err;
  }
  const row: MessageRow = {
    id: insertRow.id,
    clientId: insertRow.clientId,
    sessionId: insertRow.sessionId,
    role: insertRow.role,
    content: insertRow.content,
    toolUseId: insertRow.toolUseId ?? null,
    agentMeta: insertRow.agentMeta ?? null,
    agentKind: insertRow.agentKind ?? null,
    createdAt: insertRow.createdAt,
    rewindAt: null,
  };
  return { row, created: true };
}
