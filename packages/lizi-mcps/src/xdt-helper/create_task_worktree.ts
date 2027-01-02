import { checkWorktreeSparseProfileArg } from '@cindy/maker-shared/worktree-paths';
import { sparseProfileInput } from './list_worktree_sparse_profiles.js';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type CreateTaskWorktreeCallback = (params: {
  callerSessionId: string;
  repoDir?: string;
  baseRef?: string;
  sparseProfile?: string;
}) => Promise<
  ControlResult<
    {
      worktreePath: string;
      branch: string;
      baseRepo: string;
      sourceBranch: string;
      created: boolean;
      sparseProfile?: string;
      staleBaseReason?: string;
      temporaryLocation?: true;
      multiboxWarnings?: string[];
    },
    string
  >
>;

const DESCRIPTION =
  `Create a ${BRAND_NAME}-managed git worktree for the current task and bind it to this task, ` +
  'without restarting or moving the task. It is created at <repo>/.cindy-worktrees/<name> on a new ' +
  'cindy/<name> branch from the freshly fetched remote default branch (when that fetch fails it uses ' +
  "the newest local copy and returns base_fetched=false with a warning), shows as the task's worktree " +
  `in ${BRAND_NAME}, and is removed when the task is archived ` +
  "or deleted. The task's working directory does not change: run commands and edit files inside the " +
  'returned worktree_path. If the task already has a worktree, that one is returned with created=false. ' +
  'For large repositories call list_worktree_sparse_profiles first and choose sparse_profile by directory coverage. ' +
  'Omission creates a full checkout even if defaultProfile is set. An existing tree must match an explicit profile. ' +
  'Pass repo_dir when the task working directory is not itself the repository. Pass base_ref to branch ' +
  'from a specific branch or remote ref (e.g. "release/2.x" or "origin/release/2.x") instead of the ' +
  'remote default branch. A remote branch ("origin/...") is fetched first, so commits just pushed from ' +
  'another computer are included (when that fetch fails the local copy is used and base_fetched=false ' +
  'is returned with a warning); a local branch or commit is used as it currently exists locally. A ref ' +
  'that does not resolve fails instead of falling back to the default branch. send_to_session accepts ' +
  'the same base_ref for a new task\'s worktree. Local tasks only.';

export const TEMPORARY_LOCATION_WARNING =
  'The repository is inside a system temporary folder that the operating system clears on its own ' +
  '(for example a scratchpad under /tmp), so this worktree and its uncommitted changes can disappear ' +
  'without notice. Tell the user; for work that should last, clone the repository into a regular ' +
  'folder and create the worktree there.';

export function registerCreateTaskWorktreeTool(
  registry: XdtHelperToolRegistry,
  deps: {
    getSessionContext: () => LiziMcpSessionContext;
    createTaskWorktree: CreateTaskWorktreeCallback;
  },
): void {
  registry.register({
    name: 'create_task_worktree',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      repo_dir: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .optional()
        .describe('Absolute path of the Git repository to branch from. Defaults to the task working directory.'),
      sparse_profile: sparseProfileInput,
      base_ref: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .optional()
        .describe(
          'Branch or remote ref to branch the worktree from, e.g. "release/2.x" or "origin/release/2.x". ' +
            'A remote branch is fetched first; a local branch or commit is used as it exists locally. ' +
            'Defaults to the freshly fetched remote default branch. A ref that does not resolve fails ' +
            'instead of falling back to the default branch.',
        ),
    },
    handler: async ({ repo_dir, base_ref, sparse_profile }) => {
      const context = deps.getSessionContext();
      if (!context.sessionId && context.hostCaller?.kind === 'plugin')
        return errorPayload('UNSUPPORTED_CAPABILITY', 'A task worktree belongs to the calling task; plugins have none.');
      if (!context.sessionId)
        return errorPayload('NO_SESSION_CONTEXT', `No ${BRAND_NAME} task is bound to this call.`);
      if (context.remoteHostId)
        return errorPayload('UNSUPPORTED_CAPABILITY', 'Task worktrees can only be created for local tasks.');
      if (context.mcpCallerKind === 'descendant')
        return errorPayload('ROOT_REQUIRED', 'Ask the parent agent to create the task worktree.');
      const failure = checkWorktreeSparseProfileArg(sparse_profile, true);
      if (failure) return errorPayload(failure.errorCode, failure.message);
      const result = await deps.createTaskWorktree({
        callerSessionId: context.sessionId,
        ...(repo_dir ? { repoDir: repo_dir } : {}),
        ...(sparse_profile !== undefined ? { sparseProfile: sparse_profile } : {}),
        ...(base_ref ? { baseRef: base_ref } : {}),
      });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      const multiboxWarnings = result.multiboxWarnings?.filter((w) => w.trim().length > 0) ?? [];
      const warnings = [
        result.staleBaseReason
          ? `Could not refresh ${base_ref ? 'base_ref' : 'the remote default branch'} from its remote ` +
            `(${result.staleBaseReason}). This worktree ` +
            `starts from ${result.sourceBranch} as it exists locally and may be behind the remote. ` +
            `Tell the user, and fetch and merge the remote ${base_ref ? '' : 'default '}branch once the network is available.`
          : null,
        result.temporaryLocation ? TEMPORARY_LOCATION_WARNING : null,
        ...multiboxWarnings.map((w) => `Multibox: ${w}`),
      ].filter((warning): warning is string => warning !== null);
      return okPayload({
        worktree_path: result.worktreePath,
        branch: result.branch,
        base_repo: result.baseRepo,
        source_branch: result.sourceBranch,
        created: result.created,
        ...(result.sparseProfile ? { sparse_profile: result.sparseProfile } : {}),
        ...(result.staleBaseReason ? { base_fetched: false } : {}),
        ...(result.temporaryLocation ? { temporary_location: true } : {}),
        ...(multiboxWarnings.length > 0 ? { multibox_warnings: multiboxWarnings } : {}),
        ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      });
    },
  });
}
