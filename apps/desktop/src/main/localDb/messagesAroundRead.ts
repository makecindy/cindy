import { and, asc, desc, eq, gt, isNull, lt, or } from 'drizzle-orm';

import type { DbClient } from './client/DbClient.js';
import { clampAroundRadius } from './ipc/history.js';
import { getMessageSelectFields, hydrateLegacyUserTurnCosts, messageToCamelWithRowid } from './ipc/localHistoryViewReader.js';
import { messageRowid } from './retriedUserTurnSupersede.js';
import { messages, sessions } from './schema.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

const fields = () => ({ ...getMessageSelectFields(), rowid: messageRowid });
type AroundRow = Awaited<ReturnType<typeof selectAnchor>>;

function selectAnchor(client: DbClient, sessionId: string, messageId: string, visible: ReturnType<typeof gt>[]) {
  return client.drizzle.select(fields()).from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.sessionId, sessionId), isNull(messages.rewindAt), ...visible))
    .limit(1).then(([row]) => row);
}

export async function readMessagesAround(
  client: DbClient,
  sessionId: unknown,
  messageId: unknown,
  opts: unknown,
  restoreTaskImages?: (client: DbClient, rows: NonNullable<AroundRow>[]) => Promise<NonNullable<AroundRow>[]>,
) {
  const sid = requireString(sessionId, 'sessionId');
  const mid = requireString(messageId, 'messageId');
  const radius = clampAroundRadius((opts as { radius?: unknown } | undefined)?.radius);
  const db = client.drizzle;
  const [sessionRow] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, sid)).limit(1);
  if (!sessionRow) throwIpcError('NOT_FOUND', 'Session 不存在');
  const visible = sessionRow.clearedAt == null ? [] : [gt(messages.createdAt, sessionRow.clearedAt)];
  const anchor = await selectAnchor(client, sid, mid, visible);
  if (!anchor) throwIpcError('NOT_FOUND', 'Message 不存在');
  const side = (older: boolean) => db.select(fields()).from(messages)
    .where(and(eq(messages.sessionId, sid), isNull(messages.rewindAt), ...visible, older
      ? or(lt(messages.createdAt, anchor.createdAt), and(eq(messages.createdAt, anchor.createdAt), lt(messageRowid, anchor.rowid)))
      : or(gt(messages.createdAt, anchor.createdAt), and(eq(messages.createdAt, anchor.createdAt), gt(messageRowid, anchor.rowid)))))
    .orderBy(...(older ? [desc(messages.createdAt), desc(messageRowid)] : [asc(messages.createdAt), asc(messageRowid)]))
    .limit(radius);
  const before = await side(true);
  const after = await side(false);
  const rows = [...before.reverse(), anchor, ...after];
  return hydrateLegacyUserTurnCosts(
    (restoreTaskImages ? await restoreTaskImages(client, rows) : rows).map(messageToCamelWithRowid),
    { clearedAtMs: sessionRow.clearedAt ?? null, contiguousWindow: true },
  );
}
