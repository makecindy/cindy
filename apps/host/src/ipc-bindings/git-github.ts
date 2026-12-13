import type { GithubReadMethod } from '@cindy/maker-shared';
import { parseGithubSetupStartOptions } from '../../../desktop/src/shared/githubSetup.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { HostAssemblyContext, HostReplyScopeClaim } from '../assembly/context.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields } from './index.js';
import { GIT_WORKTREE_RESULT_FIELDS } from './git-worktree.js';
type Github = ReturnType<typeof import('../git-context/github.js').createHostGithubService>;
export interface GitGithubDeps { github: Github }

export function gitGithubReplyClaim(github: (ctx: HostAssemblyContext) => Github): HostReplyScopeClaim {
  return {
    family: 'git-github',
    replyChannels: [
      'git-context:github-item:resolve', 'git-context:github-read', 'git-context:pr-status', 'git-context:mr-status',
      'git-context:github-app:access', 'git-context:github-app:connect', 'git-context:github-app:disconnect',
      'git-context:github-app:install', 'git-context:github-app:status', 'git-context:github-setup:cancel',
      'git-context:github-setup:connection', 'git-context:github-setup:start', 'git-context:github-setup:status',
      'git-context:github-star:add', 'git-context:github-star:check',
      'git-context:pr-refs:manage', 'git-context:unwatch', 'git-context:watch',
    ],
    replyScope: (ctx, channel) => github(ctx).captureReplyScope(channel),
  };
}

export function gitGithubIpcBindings({ github }: GitGithubDeps): Record<string, HostIpcBinding> {
  const call = (handler: (ctx: HostIpcHandlerContext, args: readonly unknown[]) => unknown): HostIpcBinding =>
    async (args, ctx) => {
      try { return await handler(ctx, args); }
      catch (error) {
        if (isIpcError(error) || error instanceof HostIpcOwnerScopeChangedError) throw error;
        ctx.signal.throwIfAborted();
        throw createIpcError('PRECONDITION_FAILED', 'GitHub operation could not be completed');
      }
    };
  return {
    'git-context:github-read': call((ctx, [request]) => {
      const { method, args } = request as { method: GithubReadMethod; args: unknown };
      return github.pulls.read(ctx, method, args);
    }),
    'git-context:github-item:resolve': call((ctx, [repository, number]) =>
      github.pulls.resolve(ctx, repository as string, number as number)),
    'git-context:pr-status': call((ctx, [queries, options]) => github.pulls.statuses(ctx, queries, options)),
    'git-context:mr-status': call((ctx, [queries, options]) => github.pulls.statuses(ctx, queries, options)),
    'git-context:pr-refs:manage': call((ctx, [input]) => github.manageRefs(ctx, input as Parameters<Github['manageRefs']>[1])),
    'git-context:unwatch': call((ctx, [directory, stream]) => github.watch(ctx, stream as string, directory as string, false)),
    'git-context:watch': call((ctx, [directory, stream]) => github.watch(ctx, stream as string, directory as string, true)),
    'git-context:github-app:access': call(ctx => github.appAccess(ctx)),
    'git-context:github-app:connect': call(ctx => github.appConnect(ctx)),
    'git-context:github-app:disconnect': call(ctx => github.appDisconnect(ctx)),
    'git-context:github-app:install': call(ctx => github.appInstall(ctx)),
    'git-context:github-app:status': call(ctx => github.appStatus(ctx)),
    'git-context:github-setup:cancel': call(ctx => github.setupCancel(ctx)),
    'git-context:github-setup:connection': call(ctx => github.connection(ctx)),
    'git-context:github-setup:start': call((ctx, args) => {
      const options = parseGithubSetupStartOptions(args[0]);
      if (!options) throw createIpcError('INVALID_PARAMS', 'Invalid GitHub setup options');
      return github.setupStart(ctx, options);
    }),
    'git-context:github-setup:status': call(ctx => github.setupStatus(ctx)),
    'git-context:github-star:add': call(ctx => github.starAdd(ctx)),
    'git-context:github-star:check': call(ctx => github.starCheck(ctx)),
  };
}

const SETUP_FIELDS = { phase: 'required', mode: 'optional', organization: 'optional', download: 'optional', percent: 'optional', userCode: 'optional', verificationUrl: 'optional', error: 'optional' } as const;
const DOWNLOAD_FIELDS = {
  phase: 'required', loaded: 'required', total: 'required', percent: 'required',
  speedBps: 'required', etaSeconds: 'required', attempt: 'optional', retryReason: 'optional',
} as const;
const CONNECTION_FIELDS = { status: 'required', login: 'optional', source: 'optional' } as const;
const ACCESS_FIELDS = { status: 'required', installations: 'required' } as const;
const INSTALLATION_FIELDS = { id: 'required', owner: 'required', app: 'required', selection: 'required', visibleRepositories: 'required', suspended: 'required', permissions: 'required' } as const;
const STATUS_FIELDS = { available: 'required', login: 'optional', repositories: 'optional', unavailable: 'optional', userAuthorization: 'optional' } as const;
const OPENED_FIELDS = { opened: 'required' } as const;

export const GIT_GITHUB_RESULT_FIELDS: HostIpcResultFields = {
  'git-context:pr-refs:manage': GIT_WORKTREE_RESULT_FIELDS['git-context:pr-refs:list'],
  'git-context:github-app:access': {
    'result|0': ACCESS_FIELDS,
    'result|0.installations[]': INSTALLATION_FIELDS,
    'result|1': { status: 'required' },
  },
  'git-context:github-app:connect': { result: OPENED_FIELDS },
  'git-context:github-app:disconnect': { result: STATUS_FIELDS },
  'git-context:github-app:install': { result: OPENED_FIELDS },
  'git-context:github-app:status': { result: STATUS_FIELDS },
  'git-context:github-setup:cancel': { result: SETUP_FIELDS, 'result.download': DOWNLOAD_FIELDS },
  'git-context:github-setup:connection': { result: CONNECTION_FIELDS },
  'git-context:github-setup:start': { result: SETUP_FIELDS, 'result.download': DOWNLOAD_FIELDS },
  'git-context:github-setup:status': { result: SETUP_FIELDS, 'result.download': DOWNLOAD_FIELDS },
};
