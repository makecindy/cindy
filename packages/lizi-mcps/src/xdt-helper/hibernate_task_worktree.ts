import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type HibernateTaskWorktreeCallback = (params: {
  callerSessionId: string;
  sessionId: string;
  requireClean?: boolean;
}) => Promise<
  ControlResult<
    {
      sessionId: string;
      worktreePath: string;
      baseRepo: string;
      branch: string;
      sourceBranch?: string;
      snapshotHead: string;
      dirtyArchived: boolean;
      alreadyHibernated: boolean;
      restorable: true;
    },
    string
  >
>;

const DESCRIPTION =
  `Hibernate an idle local task's ${BRAND_NAME}-managed git worktree checkout to reclaim disk space while ` +
  'preserving its local branch, verified lossless recovery snapshot, and task binding. ' +
  'The checkout directory is removed from disk and automatically hot-restored when the task receives a ' +
  'message or runs a bound scheduled task. Uncommitted tracked/staged/untracked files are losslessly ' +
  'archived unless require_clean=true. Fails closed if the task is running, has pending input or running ' +
  'schedules, is referenced by other live sessions/subagents/standalone schedules, has unresolved merge ' +
  'conflicts, ignored files, submodules, or unsupported transforms, or is pinned by .worktree-keep. ' +
  'Cannot target the calling task itself. Local tasks only.';

export function registerHibernateTaskWorktreeTool(
  registry: XdtHelperToolRegistry,
  deps: {
    getSessionContext: () => LiziMcpSessionContext;
    hibernateTaskWorktree: HibernateTaskWorktreeCallback;
  },
): void {
  registry.register({
    name: 'hibernate_task_worktree',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      session_id: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .describe('ID of the idle local task whose managed worktree checkout should be hibernated.'),
      require_clean: z
        .boolean()
        .optional()
        .describe(
          'When true, refuse hibernation if the worktree has any uncommitted tracked, staged, or untracked changes. ' +
            'Defaults to false (losslessly archives uncommitted changes into the recovery snapshot).',
        ),
    },
    handler: async ({ session_id, require_clean }) => {
      const context = deps.getSessionContext();
      if (!context.sessionId && context.hostCaller?.kind === 'plugin') {
        return errorPayload('UNSUPPORTED_CAPABILITY', 'Plugins cannot hibernate task worktrees.');
      }
      if (!context.sessionId) {
        return errorPayload('NO_SESSION_CONTEXT', `No ${BRAND_NAME} task is bound to this call.`);
      }
      if (context.remoteHostId) {
        return errorPayload('UNSUPPORTED_CAPABILITY', 'Task worktrees can only be hibernated from local tasks.');
      }
      if (context.mcpCallerKind === 'descendant') {
        return errorPayload('ROOT_REQUIRED', 'Ask the parent agent to hibernate the task worktree.');
      }
      if (session_id === context.sessionId) {
        return errorPayload('PRECONDITION_FAILED', 'Cannot hibernate the calling task worktree while it is running.');
      }
      const result = await deps.hibernateTaskWorktree({
        callerSessionId: context.sessionId,
        sessionId: session_id,
        ...(require_clean !== undefined ? { requireClean: require_clean } : {}),
      });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        session_id: result.sessionId,
        worktree_path: result.worktreePath,
        base_repo: result.baseRepo,
        branch: result.branch,
        ...(result.sourceBranch ? { source_branch: result.sourceBranch } : {}),
        snapshot_head: result.snapshotHead,
        dirty_archived: result.dirtyArchived,
        already_hibernated: result.alreadyHibernated,
        restorable: result.restorable,
      });
    },
  });
}
