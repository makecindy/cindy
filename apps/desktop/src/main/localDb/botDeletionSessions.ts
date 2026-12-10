import path from 'node:path';
import { and, eq, ne, or, sql } from 'drizzle-orm';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';
import { teammateWorkspaceDir } from '../maker-ipc/botProjectMemory.js';
import type { DbClient } from './client/DbClient.js';
import { botSessionLinks, sessions } from './schema.js';
import { escapeLikePattern } from './workingDirHistoryFilter.js';

export async function readBotDeletionSessions(db: DbClient['drizzle'], ownerRoot: string, botId: string) {
  const links = await db
    .select({ sessionId: botSessionLinks.sessionId, source: sessions.source })
    .from(botSessionLinks)
    .leftJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(eq(botSessionLinks.botId, botId));
  const sessionIds = new Set(links.map((row) => row.sessionId));
  const ownedSessionIds = new Set(links.filter((row) => row.source === 'bot').map((row) => row.sessionId));
  const projectDir = teammateWorkspaceDir(ownerRoot, botId);
  const storedProjectDir = normalizeWorkingDirForStorage(projectDir)!;
  const windows = process.platform === 'win32';
  const candidatePattern = windows
    ? `%/${escapeLikePattern(path.win32.relative(ownerRoot, projectDir).replace(/\\/g, '/'))}%`
    : `${escapeLikePattern(storedProjectDir)}%`;
  const candidatePaths = [sessions.projectDir, sessions.workingDir].map((column) => {
    const storedPath = windows ? sql`replace(${column}, ${'\\'}, '/')` : column;
    return sql`${storedPath} LIKE ${candidatePattern} ESCAPE '!'`;
  });
  const isInProject = (directory: string | null) => {
    const normalized = normalizeWorkingDirForStorage(directory);
    return workingDirEquals(normalized, storedProjectDir)
      || (normalized?.[storedProjectDir.length] === '/'
        && workingDirEquals(normalized.slice(0, storedProjectDir.length), storedProjectDir));
  };
  const projectSessionIds = (await db
    .select({
      id: sessions.id,
      projectDir: sessions.projectDir,
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(and(ne(sessions.status, 'deleted'), or(...candidatePaths))))
    .filter((row) => {
      if (ownedSessionIds.has(row.id)) return false;
      if (sessionIds.has(row.id)) {
        if (row.remoteHostId) return false;
        if (row.worktreePath && workingDirEquals(row.workingDir, row.worktreePath)) return isInProject(row.workingDir);
      }
      return workingDirEquals(row.projectDir, storedProjectDir) || isInProject(row.workingDir);
    })
    .map((row) => row.id);
  return { sessionIds: [...sessionIds], ownedSessionIds: [...ownedSessionIds], projectSessionIds, projectDir };
}
