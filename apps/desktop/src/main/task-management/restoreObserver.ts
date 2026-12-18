import { and, eq, inArray } from 'drizzle-orm';
import { activeDataOwnerId } from '../ownerContext.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isDrizzleOfClient } from '../localDb/client/drizzleProxy.js';
import { sessions } from '../localDb/schema.js';
import { taskManagementScope, taskManagementStore } from './store.js';

export async function recordTaskArchiveRestores(
  ids: readonly string[],
  db: DbClient['drizzle'],
  assertWritable?: () => void,
): Promise<void> {
  const scope = taskManagementScope();
  const current = getCurrentDbClientSnapshot();
  if (!current || !isDrizzleOfClient(current.client, db) || current.userId !== activeDataOwnerId()) {
    throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
  }
  for (let offset = 0; offset < ids.length; offset += 128) {
    const rows = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          inArray(sessions.id, [...ids.slice(offset, offset + 128)]),
          eq(sessions.status, 'archived'),
        ),
      );
    if (scope !== taskManagementScope()) throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
    await taskManagementStore.restored(
      rows.map((row) => row.id),
      Date.now(),
      assertWritable,
    );
    if (scope !== taskManagementScope()) throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
  }
}
