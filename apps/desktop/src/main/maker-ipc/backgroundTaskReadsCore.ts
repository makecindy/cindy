import { eq } from 'drizzle-orm';
import type { BackgroundTaskOutputTailResult } from '../../shared/backgroundTaskOutput.js';
import type { WorkflowProgress } from '../../shared/workflow-progress.js';
import { readSessionBackgroundTaskOutputTail, type BackgroundTaskOutputSource } from '../background-task-output/reader.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { readWorkflowProgressForSession } from '../workflow-progress/reader.js';

export interface BackgroundTaskSessionRow {
  readonly workingDir: string | null;
  readonly sdkSessionId: string | null;
  readonly remoteHostId: string | null;
}

export interface BackgroundTaskReadSources {
  findActiveSession(sessionId: string): {
    readonly remoteHostId?: string | null;
    readonly sdkSessionId?: string | null;
    readonly workDir?: string | null;
  } | undefined;
  getLiveSession(sessionId: string): BackgroundTaskOutputSource | undefined;
  readSessionRow(sessionId: string): Promise<BackgroundTaskSessionRow | undefined>;
  homeDir(): string;
}

export async function readBackgroundTaskSessionRow(db: DbClient, sessionId: string): Promise<BackgroundTaskSessionRow | undefined> {
  const rows = await db.drizzle
    .select({ workingDir: sessions.workingDir, sdkSessionId: sessions.sdkSessionId, remoteHostId: sessions.remoteHostId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return rows[0];
}

export async function readOutputTailForSession(
  src: BackgroundTaskReadSources, sessionId: unknown, taskId: unknown,
): Promise<BackgroundTaskOutputTailResult> {
  if (typeof sessionId !== 'string' || !sessionId) return { ok: false, reason: 'forbidden' };
  try {
    const active = src.findActiveSession(sessionId);
    const live = active && !active.remoteHostId ? src.getLiveSession(sessionId) : undefined;
    return await readSessionBackgroundTaskOutputTail(live, taskId);
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
}

export async function readWorkflowProgressForTask(
  src: BackgroundTaskReadSources, sessionId: unknown, taskId: unknown,
): Promise<WorkflowProgress | null> {
  if (typeof sessionId !== 'string' || typeof taskId !== 'string' || !taskId) return null;
  try {
    const active = src.findActiveSession(sessionId);
    if (active) {
      if (active.remoteHostId || !active.workDir) return null;
      return await readWorkflowProgressForSession(src.homeDir(), active.workDir, active.sdkSessionId ?? null, taskId);
    }
    const row = await src.readSessionRow(sessionId);
    if (!row || row.remoteHostId || !row.workingDir) return null;
    return await readWorkflowProgressForSession(src.homeDir(), row.workingDir, row.sdkSessionId ?? null, taskId);
  } catch {
    return null;
  }
}
