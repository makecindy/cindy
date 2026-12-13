import { eq } from 'drizzle-orm';

import { resolveSessionGitDirLive } from '../git-context/sessionDirResolver.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import * as worktreeStore from '../worktree/worktreeStore.js';
import { runGit } from './gitRunner.js';
import {
  readSessionReviewRowSnapshot,
  resolveReviewScope as resolveReviewScopeWith,
  type ScopeResolverDeps,
} from './scopeResolverCore.js';
import type { ReviewScope } from './types.js';

export {
  readSessionReviewRowSnapshot,
  withSessionReviewRowSnapshot,
  withSessionReviewWorkspace,
  type ScopeResolverDeps,
  type SessionReviewRow,
} from './scopeResolverCore.js';

export function defaultScopeResolverDeps(): ScopeResolverDeps {
  return {
    getSessionRow: async (sessionId) => {
      const snapshot = readSessionReviewRowSnapshot(sessionId);
      if (snapshot) return snapshot;
      const db = getDbClient().drizzle;
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          worktreePath: sessions.worktreePath,
          remoteHostId: sessions.remoteHostId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      return rows[0] ?? null;
    },
    getManagedWorktreePath: (sessionId) => worktreeStore.get(sessionId)?.path ?? null,
    resolveSessionDir: resolveSessionGitDirLive,
    git: runGit,
  };
}

export function resolveReviewScope(
  sessionId: string,
  deps: ScopeResolverDeps = defaultScopeResolverDeps(),
  supportedVcs: 'git' | 'git-and-svn' = 'git',
): Promise<ReviewScope> {
  return resolveReviewScopeWith(sessionId, deps, supportedVcs);
}
