import { promises as fs } from 'node:fs';
import path from 'node:path';
import { and, eq, ne, or, sql } from 'drizzle-orm';
import { isManagedWorktreeDirectoryName } from '@cindy/maker-shared/worktree-paths';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';
import { teammateWorkspaceDir } from '../maker-ipc/botProjectMemory.js';
import type { DbClient } from './client/DbClient.js';
import { botSessionLinks, sessions } from './schema.js';
import { escapeLikePattern } from './workingDirHistoryFilter.js';

function managedWorktreeCheckoutRoot(normalizedPath: string): string | null {
  const segments = normalizedPath.split('/');
  for (let i = segments.length - 2; i >= 1; i -= 1) {
    if (!isManagedWorktreeDirectoryName(segments[i]!)) continue;
    if (!segments[i + 1]) continue;
    return segments.slice(0, i + 2).join('/');
  }
  return null;
}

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
  const canonicalProjectDir = await fs
    .realpath(ownerRoot)
    .then((realOwnerRoot) => normalizeWorkingDirForStorage(teammateWorkspaceDir(realOwnerRoot, botId)))
    .catch(() => null);
  const storedProjectDirs =
    canonicalProjectDir && !workingDirEquals(canonicalProjectDir, storedProjectDir)
      ? [storedProjectDir, canonicalProjectDir]
      : [storedProjectDir];
  const windows = process.platform === 'win32';
  const candidatePatterns = windows
    ? [`%/${escapeLikePattern(path.win32.relative(ownerRoot, projectDir).replace(/\\/g, '/'))}%`]
    : storedProjectDirs.map((dir) => `${escapeLikePattern(dir)}%`);
  const candidatePaths = [sessions.projectDir, sessions.workingDir, sessions.worktreePath].flatMap((column) => {
    const storedPath = windows ? sql`replace(${column}, ${'\\'}, '/')` : column;
    return candidatePatterns.map((pattern) => sql`${storedPath} LIKE ${pattern} ESCAPE '!'`);
  });
  const isExactProjectDir = (dir: string | null) =>
    storedProjectDirs.some((prefix) => workingDirEquals(dir, prefix));
  const isInProject = (dir: string | null) =>
    storedProjectDirs.some(
      (prefix) =>
        workingDirEquals(dir, prefix) ||
        (dir?.[prefix.length] === '/' && workingDirEquals(dir.slice(0, prefix.length), prefix)),
    );
  const candidateRows = await db
    .select({
      id: sessions.id,
      projectDir: sessions.projectDir,
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(and(ne(sessions.status, 'deleted'), or(...candidatePaths)));
  const projectSessionIds: string[] = [];
  const sessionWorktreePaths = new Set<string>();
  for (const row of candidateRows) {
    if (row.remoteHostId) continue;
    const workingDir = normalizeWorkingDirForStorage(row.workingDir);
    const worktreePath = normalizeWorkingDirForStorage(row.worktreePath);
    const storedRowProjectDir = normalizeWorkingDirForStorage(row.projectDir);
    if (worktreePath && isInProject(worktreePath)) {
      sessionWorktreePaths.add(managedWorktreeCheckoutRoot(worktreePath) ?? worktreePath);
    }
    if (workingDir) {
      const managedRoot = managedWorktreeCheckoutRoot(workingDir);
      if (managedRoot && isInProject(managedRoot)) sessionWorktreePaths.add(managedRoot);
    }
    if (ownedSessionIds.has(row.id)) continue;
    const matchesProject =
      sessionIds.has(row.id) && workingDir !== null
        ? isInProject(workingDir)
        : isExactProjectDir(storedRowProjectDir) || isInProject(workingDir);
    if (!matchesProject) continue;
    projectSessionIds.push(row.id);
  }
  return {
    sessionIds: [...sessionIds],
    ownedSessionIds: [...ownedSessionIds],
    projectSessionIds,
    projectDir,
    sessionWorktreePaths: [...sessionWorktreePaths],
  };
}
