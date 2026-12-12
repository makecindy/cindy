import { eq } from 'drizzle-orm';
import type { ForkRequest } from '@cindy/maker-shared/fork-request';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { sessionToCamel } from '../localDb/mapper.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function readForkRequestSession(
  client: DbClient, request: ForkRequest, childId: string, assertCurrent: () => void | Promise<void>,
) {
  await assertCurrent();
  const [source] = await client.drizzle.select({ id: sessions.id, status: sessions.status }).from(sessions)
    .where(eq(sessions.id, request.sourceSessionId)).limit(1);
  if (!source || source.status === 'deleted') throwIpcError('NOT_FOUND', 'Source task is unavailable');
  const [child] = await client.drizzle.select().from(sessions).where(eq(sessions.id, childId)).limit(1);
  await assertCurrent();
  if (child) {
    if (child.parentSessionId !== request.sourceSessionId || child.forkedAtMessageId !== request.messageClientId
      || child.status === 'deleted') throwIpcError('NOT_FOUND', 'Fork result is unavailable');
    const counts = await client.queryOne<{ n: number }>('SELECT count(*) AS n FROM messages WHERE session_id = ? AND rewind_at IS NULL', [child.id]);
    await assertCurrent();
    return sessionToCamel({ ...child, messageCount: counts?.n ?? 0 });
  }
}
