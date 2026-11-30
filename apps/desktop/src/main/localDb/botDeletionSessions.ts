import path from 'node:path';
import { and, eq, ne, or, sql } from 'drizzle-orm';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';
import { teammateWorkspaceDir } from '../maker-ipc/botProjectMemory.js';
import type { DbClient } from './client/DbClient.js';
import { botSessionLinks, sessions } from './schema.js';
import { escapeLikePattern } from './workingDirHistoryFilter.js';

/** Find a teammate's own tasks and tasks under its managed project. */
export async function readBotDeletionSessions(db: DbClient['drizzle'], ownerRoot: string, botId: string) {
  const links = await db
    .select({ sessionId: botSessionLinks.sessionId })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.botId, botId));
  const sessionIds = [...new Set(links.map((row) => row.sessionId))];
  // Its project goes with it (2026-11-10): automation runs and tasks the teammate opened in its own
  // project follow the same keep-or-delete choice, and the project leaves the project list.
  const projectDir = teammateWorkspaceDir(ownerRoot, botId);
  const storedProjectDir = normalizeWorkingDirForStorage(projectDir)!;
  const windows = process.platform === 'win32';
  // SQLite LIKE folds only ASCII. On Windows narrow by the owner-relative Bot subtree, then
  // check the full path below so Unicode casing, UNC and long-path spellings cannot be missed.
  const candidatePattern = windows
    ? `%/${escapeLikePattern(path.win32.relative(ownerRoot, projectDir).replace(/\\/g, '/'))}%`
    : `${escapeLikePattern(storedProjectDir)}%`;
  const candidatePaths = [sessions.projectDir, sessions.workingDir].map((column) => {
    const storedPath = windows ? sql`replace(${column}, ${'\\'}, '/')` : column;
    return sql`${storedPath} LIKE ${candidatePattern} ESCAPE '!'`;
  });
  const projectSessionIds = (await db
    .select({ id: sessions.id, projectDir: sessions.projectDir, workingDir: sessions.workingDir })
    .from(sessions)
    .where(and(ne(sessions.status, 'deleted'), or(...candidatePaths))))
    .filter((row) => {
      const workingDir = normalizeWorkingDirForStorage(row.workingDir);
      return !sessionIds.includes(row.id) && (
        workingDirEquals(row.projectDir, storedProjectDir)
        || workingDirEquals(workingDir, storedProjectDir)
        || (workingDir?.[storedProjectDir.length] === '/'
          && workingDirEquals(workingDir.slice(0, storedProjectDir.length), storedProjectDir))
      );
    })
    .map((row) => row.id);
  return { sessionIds, projectSessionIds, projectDir };
}
