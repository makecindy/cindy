import type { createHostProfile } from '../ipc-bindings/profile.js';
import type { HostGithubAssemblyPorts } from './git-github.js';
import type { HostGhostsIpcService } from '../plugins/ghosts-ipc-service.js';
import type { OwnerLocationResetPorts } from './owner-location-resets.js';
import type { HostLearnAssemblyPorts } from './learn.js';
import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostProviderCustomAssemblyPorts } from './provider-custom.js';
import type { HostWorktreeWritePorts } from '../ipc-bindings/worktree-lifecycle.js';
import type { HostImBindingAssemblyPorts } from './im-bindings.js';
import type { MakerGoalDeps } from '../ipc-bindings/maker-goal.js';
import type { RemoteSshDeps } from '../ipc-bindings/remote-ssh.js';
import type { HostAuxiliaryModelsAssemblyPorts } from './maker-auxiliary-models.js';
import type { HostClaudeOAuthAssemblyPorts } from './maker-provider-auth.js';
import type { AgentResourceSettingsIpcDeps } from '../ipc-bindings/agent-resource-settings.js';
import type { HostAgentBinariesAssemblyPorts } from './maker-agent-binaries.js';
import type { HostSubscriptionPoolQuotaAssemblyPorts } from './maker-subscription-pool.js';
import type { HostPluginAuthorAssemblyPorts } from './plugin-author.js';
import type { HostProviderCatalogAssemblyPorts } from './provider-catalog.js';

export type HostOwnerIngressPorts = AgentResourceSettingsIpcDeps['agentResourceSettings'];

import type { CompanionCloudReadPort } from '../ipc-bindings/companion-cloud.js';

export interface HostProviderGroupReplyPorts {
  readonly replySources: readonly [() => unknown, ...(() => unknown)[]];
}

export interface HostAssemblyEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface HostAssemblyContext {
  readonly profileDir: string;
  readonly github: HostGithubAssemblyPorts;
  readonly goal: MakerGoalDeps['goal'];
  readonly imBindings: HostImBindingAssemblyPorts | undefined;
  readonly remoteSsh: RemoteSshDeps;
  readonly canPublishSkillhub: () => boolean;
  readonly ownerLocationResets?: () => OwnerLocationResetPorts;
  readonly learn?: HostLearnAssemblyPorts;
  readonly profile: ReturnType<typeof createHostProfile>;
  readonly ownerId: () => string | null;
  readonly companionCloudReads: () => CompanionCloudReadPort | undefined;
  readonly assertWritable: () => void;
  readonly getGhostsIpcService: () => HostGhostsIpcService | null;
  readonly localDbAdmission: HostTaskWriteAdmissionDeps;
  readonly publish: (event: HostAssemblyEvent) => void;
  readonly providerCustom: HostProviderCustomAssemblyPorts;
  readonly auxiliaryModels: HostAuxiliaryModelsAssemblyPorts;
  readonly claudeOAuth: HostClaudeOAuthAssemblyPorts;
  readonly providerGroup: () => HostProviderGroupReplyPorts | null;
  readonly profileHoldGeneration: () => number;
  readonly ownerIngress: HostOwnerIngressPorts;
  readonly providerCatalog: HostProviderCatalogAssemblyPorts;
  readonly subscriptionPoolQuota: HostSubscriptionPoolQuotaAssemblyPorts;
  readonly pluginAuthor: HostPluginAuthorAssemblyPorts;
  readonly agentBinaries: HostAgentBinariesAssemblyPorts;
  readonly worktreeWrites: HostWorktreeWritePorts;
}

export interface HostAssemblySources {
  readonly profileDir: string;
  readonly github: HostGithubAssemblyPorts;
  readonly goal: MakerGoalDeps['goal'];
  readonly imBindings?: HostImBindingAssemblyPorts;
  readonly remoteSsh?: RemoteSshDeps;
  readonly canPublishSkillhub?: () => boolean;
  readonly ownerLocationResets?: () => OwnerLocationResetPorts;
  readonly learn?: HostLearnAssemblyPorts;
  readonly profile: ReturnType<typeof createHostProfile>;
  readonly runtime: { readonly owner: string | null };
  readonly companionCloudReads?: () => CompanionCloudReadPort | undefined;
  readonly eventHub: { publish(event: HostAssemblyEvent): unknown };
  readonly assertWritable: () => void;
  readonly localDbAdmission: HostTaskWriteAdmissionDeps;
  readonly providerCustom: HostProviderCustomAssemblyPorts;
  readonly auxiliaryModels: HostAuxiliaryModelsAssemblyPorts;
  readonly claudeOAuth: HostClaudeOAuthAssemblyPorts;
  readonly providerGroup?: () => HostProviderGroupReplyPorts | null;
  readonly profileHoldGeneration: () => number;
  readonly ownerIngress: HostOwnerIngressPorts;
  readonly providerCatalog: HostProviderCatalogAssemblyPorts;
  readonly subscriptionPoolQuota: HostSubscriptionPoolQuotaAssemblyPorts;
  readonly pluginAuthor: HostPluginAuthorAssemblyPorts;
  readonly agentBinaries: HostAgentBinariesAssemblyPorts;
  readonly getGhostsIpcService: () => HostGhostsIpcService | null;
  readonly worktreeWrites: HostWorktreeWritePorts;
}

export function createHostAssemblyContext(sources: HostAssemblySources): HostAssemblyContext {
  return {
    profileDir: sources.profileDir,
    github: sources.github,
    goal: sources.goal,
    imBindings: sources.imBindings,
    remoteSsh: { getSshRuntime: () => sources.remoteSsh?.getSshRuntime() ?? null },
    canPublishSkillhub: () => sources.canPublishSkillhub?.() ?? false,
    providerGroup: () => sources.providerGroup?.() ?? null,
    ownerLocationResets: sources.ownerLocationResets,
    get learn() {
      return sources.learn;
    },
    get profile() {
      return sources.profile;
    },
    ownerId: () => sources.runtime.owner ?? null,
    companionCloudReads: () => sources.companionCloudReads?.(),
    assertWritable: () => sources.assertWritable(),
    profileHoldGeneration: () => sources.profileHoldGeneration(),
    getGhostsIpcService: () => sources.getGhostsIpcService(),
    localDbAdmission: {
      readOwnerStamp: () => sources.localDbAdmission.readOwnerStamp(),
      isOwnerBoundaryPending: () => sources.localDbAdmission.isOwnerBoundaryPending(),
      profileHoldGeneration: () => sources.localDbAdmission.profileHoldGeneration(),
      assertWritable: () => sources.localDbAdmission.assertWritable(),
    },
    publish: (event) => {
      sources.eventHub.publish(event);
    },
    get providerCustom() {
      return sources.providerCustom;
    },
    get auxiliaryModels() {
      return sources.auxiliaryModels;
    },
    get claudeOAuth() {
      return sources.claudeOAuth;
    },
    get ownerIngress() {
      return sources.ownerIngress;
    },
    get providerCatalog() {
      return sources.providerCatalog;
    },
    get subscriptionPoolQuota() {
      return sources.subscriptionPoolQuota;
    },
    get pluginAuthor() {
      return sources.pluginAuthor;
    },
    get agentBinaries() {
      return sources.agentBinaries;
    },
    get worktreeWrites() {
      return sources.worktreeWrites;
    },
  };
}

export interface HostReplyScopeClaim {
  readonly family: string;
  readonly replyChannels: readonly [string, ...string[]];
  readonly replyScope: (ctx: HostAssemblyContext, channel: string) => () => boolean;
}

type HostFamilyReplyScope =
  | Omit<HostReplyScopeClaim, 'family'>
  | { readonly replyChannels?: undefined; readonly replyScope?: undefined };

type NativeOwnerPushChannel = string | { readonly channel: string; readonly stampedOnly: true };

export type HostFamilyAssembly = HostFamilyReplyScope & {
  readonly family: string;
  readonly nativeOwnerPushChannels?: readonly [NativeOwnerPushChannel, ...NativeOwnerPushChannel[]];
  readonly resultFields: HostIpcResultFields;
  readonly bind: (ctx: HostAssemblyContext) => Record<string, HostIpcBinding>;
};
