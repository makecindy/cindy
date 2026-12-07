import { openSystemBrowser } from '../browser-open.mjs';
import { createHostGithubService, type GithubHostDeps } from '../git-context/github.js';
import {
  captureGithubReplyScope, GIT_GITHUB_RESULT_FIELDS, gitGithubIpcBindings,
} from '../ipc-bindings/git-github.js';
import { resolveHostRegion } from '../profile-path.mjs';
import type { HostAssemblyContext, HostAssemblyEvent, HostFamilyAssembly } from './context.js';

export interface HostGithubAssemblyPorts extends Pick<GithubHostDeps,
  'owner' | 'isBoundaryPending' | 'profileHoldGeneration' | 'held' | 'serverApi'> {
  readonly realm: () => string | null | undefined;
  readonly onHold: (listener: () => void) => void;
  readonly onOwnerStop: (listener: () => void) => void;
}

const connectedChannel = 'git-context:github-connected';
const services = new WeakMap<HostAssemblyContext, ReturnType<typeof createHostGithubService>>();

function githubFor(ctx: HostAssemblyContext) {
  const existing = services.get(ctx);
  if (existing) return existing;
  const ports = ctx.github;
  const github = createHostGithubService({
    owner: ports.owner, isBoundaryPending: ports.isBoundaryPending,
    profileHoldGeneration: ports.profileHoldGeneration, held: ports.held,
    profileDir: ctx.profileDir, assertWritable: ctx.assertWritable, serverApi: ports.serverApi,
    region() {
      const realm = ports.realm();
      return realm === 'cn' || realm === 'global' ? realm : resolveHostRegion();
    },
    openExternal: async url => { await openSystemBrowser(url); },
    changed: ownerStamp => ctx.publish({ type: 'plugin_push', channel: connectedChannel, ownerStamp }),
  });
  ports.onHold(github.cancelBackground);
  ports.onOwnerStop(github.cancelBackground);
  services.set(ctx, github);
  return github;
}

export const gitGithubFamily: HostFamilyAssembly = {
  family: 'git-github',
  resultFields: GIT_GITHUB_RESULT_FIELDS,
  bind: ctx => gitGithubIpcBindings({ github: githubFor(ctx) }),
};

export const captureAssembledGithubReplyScope = (ctx: HostAssemblyContext, channel: string) =>
  captureGithubReplyScope(channel, githubFor(ctx));

export const isGithubConnectedEvent = (event: HostAssemblyEvent) =>
  event.type === 'plugin_push' && event.channel === connectedChannel;
