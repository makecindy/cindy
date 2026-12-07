import { and, eq, isNull } from 'drizzle-orm';
import { getDbClient } from './client/current.js';
import { botSessionLinks, sessions, sessionTaskTags, taskTags } from './schema.js';
import { createLogger } from '../logger.js';

const log = createLogger('sessions');

export interface SessionFsSnapshot {
  workingDir: string | null;
  permissionMode: string;
  planModeEnabled: boolean;
  remoteHostId: string | null;
  workspaceKind?: 'project' | 'dialogue' | null;
  status?: 'active' | 'archived' | 'deleted' | null;
  source?: string | null;
  orcaRole?: 'lead' | 'worker' | null;
  titleSource?: 'default' | 'auto' | 'user' | null;
  pinnedAt?: number | null;
  hiddenAt?: number | null;
  worktreePath?: string | null;
  hasTags?: boolean;
  isCompanion?: boolean;
}

export async function getSessionFsSnapshot(id: string): Promise<SessionFsSnapshot | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({
        workingDir: sessions.workingDir,
        permissionMode: sessions.permissionMode,
        planModeEnabled: sessions.planModeEnabled,
        remoteHostId: sessions.remoteHostId,
        workspaceKind: sessions.workspaceKind,
        status: sessions.status,
        source: sessions.source,
        orcaRole: sessions.orcaRole,
        titleSource: sessions.titleSource,
        pinnedAt: sessions.pinnedAt,
        hiddenAt: sessions.hiddenAt,
        worktreePath: sessions.worktreePath,
      })
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);
    if (!row) return null;

    // Auxiliary lookups fail open so a transient query error or minimal test schema
    // never breaks the primary session FS snapshot.
    let hasTags: boolean | undefined;
    try {
      const [tagRow] = await db
        .select({ tagId: sessionTaskTags.tagId })
        .from(sessionTaskTags)
        .innerJoin(taskTags, eq(taskTags.id, sessionTaskTags.tagId))
        .where(eq(sessionTaskTags.sessionId, id))
        .limit(1);
      hasTags = tagRow !== undefined;
    } catch {
      hasTags = undefined;
    }

    let isCompanion: boolean | undefined;
    try {
      const [botRow] = await db
        .select({ botId: botSessionLinks.botId })
        .from(botSessionLinks)
        .where(and(eq(botSessionLinks.sessionId, id), isNull(botSessionLinks.archivedAt)))
        .limit(1);
      isCompanion = botRow !== undefined;
    } catch {
      isCompanion = undefined;
    }

    return {
      ...row,
      ...(hasTags !== undefined ? { hasTags } : {}),
      ...(isCompanion !== undefined ? { isCompanion } : {}),
    };
  } catch (err) {
    log.warn('getSessionFsSnapshot failed', {
      sessionId: id,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
