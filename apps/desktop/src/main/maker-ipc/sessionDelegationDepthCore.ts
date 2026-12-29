import { eq } from 'drizzle-orm';

import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';

export type SessionDelegationDepthDb = Pick<DbClient, 'drizzle'>;

export async function readSessionDelegationDepth(
  db: SessionDelegationDepthDb | null | undefined,
  sessionId: string,
  maxHops: number,
): Promise<number> {
  if (!db || !sessionId || !Number.isFinite(maxHops) || maxHops <= 0) {
    return 0;
  }
  const bound = Math.floor(maxHops);
  const visited = new Set<string>([sessionId]);
  let currentId = sessionId;
  let depth = 0;

  while (depth < bound) {
    const [row] = await db.drizzle
      .select({ createdBySession: sessions.createdBySession })
      .from(sessions)
      .where(eq(sessions.id, currentId))
      .limit(1);
    const origin = parseSessionCreatedBy(row?.createdBySession ?? null);
    if (!origin) break;
    depth += 1;
    if (origin.deviceId || origin.sessionId.includes('::')) {
      break;
    }
    if (visited.has(origin.sessionId)) {
      break;
    }
    visited.add(origin.sessionId);
    currentId = origin.sessionId;
  }

  return depth;
}
