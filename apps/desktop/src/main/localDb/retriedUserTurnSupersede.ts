import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { getDbClient } from './client/current.js';
import { messages } from './schema.js';

export const messageRowid = sql<number>`rowid`;

export interface RetriedUserTurnSupersedePorts<OwnerScope> {
  captureOwnerBroadcastScope(): OwnerScope | null;
  isOwnerBroadcastScopeCurrent(scope: OwnerScope | null | undefined): boolean;
  broadcastMessageDeleted(
    payload: { sessionId: string; clientId: string; clientIds?: string[] },
    ownerScope?: OwnerScope | null,
  ): void;
}

export async function supersedeRetriedUserTurnWithPorts<OwnerScope>(
  sessionId: string,
  args: { supersededUserClientId: string; retryUserClientId: string },
  { captureOwnerBroadcastScope, isOwnerBroadcastScopeCurrent, broadcastMessageDeleted }: RetriedUserTurnSupersedePorts<OwnerScope>,
): Promise<string[]> {
  const ownerScope = captureOwnerBroadcastScope();
  const db = getDbClient().drizzle;
  const [oldRow] = await db
    .select({
      clientId: messages.clientId,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, args.supersededUserClientId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
      ),
    )
    .limit(1);
  const [retryRow] = await db
    .select({ createdAt: messages.createdAt, rowid: messageRowid })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, args.retryUserClientId)))
    .limit(1);
  if (!oldRow || !retryRow) return [];
  const errorRows = await db
    .select({ clientId: messages.clientId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'error'),
        isNull(messages.rewindAt),
        or(
          gt(messages.createdAt, oldRow.createdAt),
          and(eq(messages.createdAt, oldRow.createdAt), gt(messageRowid, oldRow.rowid)),
        ),
        or(
          lt(messages.createdAt, retryRow.createdAt),
          and(eq(messages.createdAt, retryRow.createdAt), lt(messageRowid, retryRow.rowid)),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  const clientIds = [oldRow.clientId, ...errorRows.map((r) => r.clientId)];
  if (!isOwnerBroadcastScopeCurrent(ownerScope)) return [];
  await db
    .update(messages)
    .set({ rewindAt: Date.now() })
    .where(
      and(
        eq(messages.sessionId, sessionId),
        inArray(messages.clientId, clientIds),
        isNull(messages.rewindAt),
      ),
    );
  if (isOwnerBroadcastScopeCurrent(ownerScope)) {
    broadcastMessageDeleted({ sessionId, clientId: oldRow.clientId, clientIds }, ownerScope);
  }
  return clientIds;
}
