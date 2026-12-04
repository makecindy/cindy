import { and, eq, gte, isNull, lt, ne, or } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { MANAGED_WORKTREE_DIR_NAMES } from '@cindy/maker-shared/worktree-paths';
import type * as schema from '../localDb/schema.js';
import { sessions } from '../localDb/schema.js';

/**
 * Select saved SSH project records that can authorize the fixed draft HEAD read.
 * Kept separate from the IPC adapter so the production Drizzle query is covered
 * against SQLite rather than a mocked `findProjects` callback.
 */
export async function findSshDraftProjectRows(
  db: BetterSQLite3Database<typeof schema>,
  hostId: string,
  workingDir: string,
) {
  const eligible = and(
    eq(sessions.remoteHostId, hostId),
    eq(sessions.workspaceKind, 'project'),
    ne(sessions.status, 'deleted'),
    isNull(sessions.hiddenAt),
  );
  const columns = {
    remoteHostId: sessions.remoteHostId,
    workingDir: sessions.workingDir,
    projectDir: sessions.projectDir,
  };
  const [direct] = await db
    .select(columns)
    .from(sessions)
    .where(and(eligible, eq(sessions.workingDir, workingDir)))
    .limit(1);
  if (direct) return [direct];

  const prefix = workingDir.endsWith('/') ? workingDir : `${workingDir}/`;
  const worktreeDirs = [...MANAGED_WORKTREE_DIR_NAMES, '.worktrees', '.claude/worktrees'];
  return db
    .selectDistinct(columns)
    .from(sessions)
    .where(and(eligible, or(
      eq(sessions.projectDir, workingDir),
      and(isNull(sessions.projectDir), or(...worktreeDirs.map((container) => {
        const base = prefix + container;
        // The binary range tests a literal slash prefix using the cwd index.
        return and(gte(sessions.workingDir, `${base}/`), lt(sessions.workingDir, `${base}0`));
      }))),
    )))
    .limit(8);
}
