import { eq } from 'drizzle-orm';
import type { DbClient } from '../client/DbClient.js';
import { sessions } from '../schema.js';

export async function setSessionWorkingDir(db: DbClient, sessionId: string, workingDir: string): Promise<void> {
  await db.drizzle.update(sessions).set({ workingDir }).where(eq(sessions.id, sessionId)).run();
}
