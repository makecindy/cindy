import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import { sessions, sessionTaskTags, taskTags } from './schema.js';

export type AutoRenameSessionTitleSkipReason = 'tagged' | 'user_customized' | 'not_active';

export type AutoRenameSessionTitleResult =
  | {
      ok: true;
      sessionId: string;
      title: string;
      skipped: boolean;
      skipReason?: AutoRenameSessionTitleSkipReason;
    }
  | {
      ok: false;
      errorCode: 'NOT_FOUND';
      message: string;
    };

export interface AutoRenameSessionTitleUpdatedRow {
  id: string;
  title: string;
  status: string;
  workingDir: string | null;
  workspaceKind: string;
}

export type AutoRenameSessionTitleCoreResult =
  | {
      ok: true;
      sessionId: string;
      title: string;
      skipped: false;
      updatedRow: AutoRenameSessionTitleUpdatedRow;
    }
  | {
      ok: true;
      sessionId: string;
      title: string;
      skipped: true;
      skipReason?: AutoRenameSessionTitleSkipReason;
    }
  | {
      ok: false;
      errorCode: 'NOT_FOUND';
      message: string;
    };

export async function autoRenameSessionTitleInDrizzle(
  db: DbClient['drizzle'],
  sessionId: string,
  title: string,
): Promise<AutoRenameSessionTitleCoreResult> {
  const cleanTitle = title.trim().replace(/\s+/g, ' ');

  const [updated] = await db
    .update(sessions)
    .set({ title: cleanTitle, titleSource: 'auto' })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.status, 'active'),
        inArray(sessions.titleSource, ['default', 'auto']),
        sql`NOT EXISTS (SELECT 1 FROM session_task_tags st INNER JOIN task_tags t ON t.id = st.tag_id WHERE st.session_id = ${sessions.id})`,
      ),
    )
    .returning({
      id: sessions.id,
      title: sessions.title,
      status: sessions.status,
      workingDir: sessions.workingDir,
      workspaceKind: sessions.workspaceKind,
    });

  if (updated) {
    return {
      ok: true,
      sessionId: updated.id,
      title: updated.title,
      skipped: false,
      updatedRow: updated,
    };
  }

  const [existing] = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      status: sessions.status,
      titleSource: sessions.titleSource,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);

  if (!existing) {
    return { ok: false, errorCode: 'NOT_FOUND', message: `Session 不存在: ${sessionId}` };
  }
  if (existing.status !== 'active') {
    return { ok: true, sessionId: existing.id, title: existing.title, skipped: true, skipReason: 'not_active' };
  }
  if (existing.titleSource !== 'default' && existing.titleSource !== 'auto') {
    return { ok: true, sessionId: existing.id, title: existing.title, skipped: true, skipReason: 'user_customized' };
  }
  const [tagRow] = await db
    .select({ tagId: sessionTaskTags.tagId })
    .from(sessionTaskTags)
    .innerJoin(taskTags, eq(taskTags.id, sessionTaskTags.tagId))
    .where(eq(sessionTaskTags.sessionId, sessionId))
    .limit(1);
  if (tagRow) {
    return { ok: true, sessionId: existing.id, title: existing.title, skipped: true, skipReason: 'tagged' };
  }
  return { ok: true, sessionId: existing.id, title: existing.title, skipped: true };
}
