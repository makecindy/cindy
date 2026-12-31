import { textMentionsWebAddress, type WebTunnelAddress } from '@cindy/device-link';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { messages, sessions } from '../localDb/schema.js';
import type { WebTunnelTask } from './webTunnelTarget.js';

const MAX_MATCHING_MESSAGES = 50;

export async function readWebTunnelTask(sessionId: string, client: DbClient = getDbClient()): Promise<WebTunnelTask | null> {
  const [row] = await client.drizzle
    .select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row ? { open: row.status === 'active', runsElsewhere: !!row.remoteHostId } : null;
}

export async function taskMentionsWebAddress(
  sessionId: string,
  address: WebTunnelAddress,
  client: DbClient = getDbClient(),
): Promise<boolean> {
  const [session] = await client.drizzle
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session) return false;
  const needle = `http://${address.host}${address.port === 80 ? '' : `:${address.port}`}`;
  const rows = await client.drizzle
    .select({ content: messages.content })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      inArray(messages.role, ['user', 'assistant']),
      isNull(messages.rewindAt),
      sql`instr(lower(${messages.content}), ${needle}) > 0`,
      ...(session.clearedAt == null ? [] : [gt(messages.createdAt, session.clearedAt)]),
    ))
    .orderBy(desc(messages.createdAt))
    .limit(MAX_MATCHING_MESSAGES);
  return rows.some((row) => textMentionsWebAddress(row.content, address));
}
