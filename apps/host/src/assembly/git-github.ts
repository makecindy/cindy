import { openSystemBrowser } from '../browser-open.mjs';
import { createHostGithubService, type GithubHostDeps } from '../git-context/github.js';
import { GIT_GITHUB_RESULT_FIELDS, gitGithubIpcBindings, gitGithubReplyClaim } from '../ipc-bindings/git-github.js';
import { resolveHostRegion } from '../profile-path.mjs';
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
const services = new WeakMap<HostAssemblyContext, ReturnType<typeof createHostGithubService>>();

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
  });
  ports.onHold(github.cancelBackground);
  ports.onOwnerStop(github.cancelBackground);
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
  nativeOwnerPushChannels: [connectedChannel],
} satisfies HostFamilyAssembly;
