import { createId } from '@paralleldrive/cuid2';
import { and, eq } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import type { MessageInsertArgs, MessagePublicationGuard } from './client/tx/types.js';
import { messages, sessions } from './schema.js';
import { messageCreateToRow } from './mapper.js';
import type { MessageRole, AgentMeta } from '../../renderer/lib/ccAgent.types.js';

type MessageRow = typeof messages.$inferSelect;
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
  acceptInboxInput?: boolean;
}

export async function writeMessageRow(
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
    if (existing.length > 0) return { row: existing[0], created: false };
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
        return { row: existingAfterGuard, created: false };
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
    const after = await db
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
      const actual = sessionAfterError?.clearedAt ?? null;
      const existingAfterError = after[0];
      if (
        existingAfterError &&
        actual === expected &&
        existingAfterError.rewindAt === null &&
        (expected === null || existingAfterError.createdAt > expected)
      ) {
        return { row: existingAfterError, created: false };
      }
      if (actual !== expected) {
        throw Object.assign(
          new Error(
            `REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=${expected ?? 'null'}; currentClearBoundaryMs=${actual ?? 'null'}`,
          ),
          { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' },
        );
      }
    } else if (after.length > 0) {
      return { row: after[0], created: false };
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
