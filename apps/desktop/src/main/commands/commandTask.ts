import { eq } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';

export interface CommandTask {
  workingDir: string | null;
  remoteHostId: string | null;
}

export async function readCommandTask(sessionId: string): Promise<CommandTask | null> {
  const [row] = await getDbClient().drizzle
    .select({ workingDir: sessions.workingDir, remoteHostId: sessions.remoteHostId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row ?? null;
}
