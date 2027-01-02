import { openSystemBrowser } from '../browser-open.mjs';
import { createHostGithubService, type GithubHostDeps } from '../git-context/github.js';
import { GIT_GITHUB_RESULT_FIELDS, gitGithubIpcBindings, gitGithubReplyClaim } from '../ipc-bindings/git-github.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { PrFollowWatch } from '../../../desktop/src/main/git-context/prFollowWatch.js';
import { setPrRefsChangedListener } from '../../../desktop/src/main/git-context/prRefsStore.js';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

export interface HostGithubAssemblyPorts extends Pick<GithubHostDeps,
  'owner' | 'isBoundaryPending' | 'profileHoldGeneration' | 'held' | 'serverApi'> {
  readonly deviceId: () => string;
  readonly captureGitlabCredentialReader?: GithubHostDeps['captureGitlabCredentialReader'];
  readonly readGitlabToken?: GithubHostDeps['readGitlabToken'];
  readonly realm: () => string | null | undefined;
  readonly onHold: (listener: () => void) => void;
  readonly onOwnerStop: (listener: () => void) => void;
}

const connectedChannel = 'git-context:github-connected';
const headChangedChannel = 'git-context:changed';
const refsChangedChannel = 'git-context:pr-refs-changed';
const statusChangedChannel = 'git-context:pr-status-changed';
const services = new WeakMap<HostAssemblyContext, ReturnType<typeof createHostGithubService>>();
const watchers = new WeakMap<HostAssemblyContext, Pick<PrFollowWatch, 'observe' | 'reset'>>();

function githubFor(ctx: HostAssemblyContext) {
  const existing = services.get(ctx);
  if (existing) return existing;
  const ports = ctx.github;
  const github = createHostGithubService({
    owner: ports.owner, isBoundaryPending: ports.isBoundaryPending,
    profileHoldGeneration: ports.profileHoldGeneration, held: ports.held,
    deviceId: ports.deviceId, readGitlabToken: ports.readGitlabToken, captureGitlabCredentialReader: ports.captureGitlabCredentialReader,
    profileDir: ctx.profileDir, assertWritable: ctx.assertWritable, serverApi: ports.serverApi,
    region() {
      const realm = ports.realm();
      return realm === 'cn' || realm === 'global' ? realm : resolveHostRegion();
    },
    openExternal: async url => { await openSystemBrowser(url); },
    changed: ownerStamp => ctx.publish({ type: 'plugin_push', channel: connectedChannel, ownerStamp }),
    headChanged: (gitWatchStream, ownerStamp, payload) =>
      ctx.publish({ type: 'plugin_push', channel: headChangedChannel, gitWatchStream, ownerStamp, payload }),
    statusChanged: (ownerStamp, payload) =>
      ctx.publish({ type: 'plugin_push', channel: statusChangedChannel, ownerStamp, payload }),
    pullRequestObserved: (query, result) => watchers.get(ctx)?.observe(query, result),
    pullRequestsInvalidated: () => watchers.get(ctx)?.reset(),
  });
  setPrRefsChangedListener((sessionId, client, pluginTaskPrOnly) => {
    const ownerStamp = ports.owner();
    const current = getCurrentDbClientSnapshot();
    if (current?.client === client && current.userId === ownerStamp.dataOwnerId && !ports.isBoundaryPending() && !ports.held()) {
      ctx.publish({ type: 'plugin_push', channel: refsChangedChannel, ownerStamp, payload: pluginTaskPrOnly ? { sessionId, pluginTaskPrOnly } : { sessionId } });
    }
  });
  ports.onHold(() => { github.cancelBackground(); github.pulls.invalidateStatuses(); github.watches.pause(); });
  ports.onOwnerStop(() => { github.cancelBackground(); github.pulls.invalidateStatuses(); github.watches.clear(); });
  services.set(ctx, github);
  return github;
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly github: HostGithubAssemblyPorts; }
}

export const gitGithubFamily = {
  ports: { github: 'eager' },
  ...gitGithubReplyClaim(githubFor),
  resultFields: GIT_GITHUB_RESULT_FIELDS,
  bind: ctx => gitGithubIpcBindings({ github: githubFor(ctx) }),
  nativeOwnerPushChannels: [connectedChannel, headChangedChannel, refsChangedChannel, statusChangedChannel],
} satisfies HostFamilyAssembly;

export const connectAssembledGitWatch = (ctx: HostAssemblyContext, stream: string, owner: HostIpcOwnerStamp) =>
  githubFor(ctx).watches.connect(stream, owner);

export const resumeAssembledGitWatches = (ctx: HostAssemblyContext) => githubFor(ctx).watches.resume();

export const watchAssembledPullRequests = (ctx: HostAssemblyContext, watcher: Pick<PrFollowWatch, 'observe' | 'reset'>) => {
  watchers.set(ctx, watcher);
};

export const assembledPullRequestReader = (ctx: HostAssemblyContext) => githubFor(ctx).pulls;

export const assembledGithubTokenReader = (ctx: HostAssemblyContext) =>
  (caller: Parameters<ReturnType<typeof createHostGithubService>['readLocalToken']>[0]) =>
    githubFor(ctx).readLocalToken(caller);
