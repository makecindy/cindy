import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { BUILTIN_API_KEY_REPLY_SCOPE } from '../ipc-bindings/builtin-api-key.js';
import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';
import { MAKER_SCHEDULE_READ_REPLY_SCOPE } from '../ipc-bindings/maker-schedule.js';
import { SKILLHUB_WRITE_REPLY_SCOPE } from '../ipc-bindings/skillhub-reply-scope.js';
import { billingFamily } from './billing.js';
import { botDirectMessagesAssembly } from './bot-direct-messages.js';
import { botResourcesFamily } from './bot-resources.js';
import { companionCloudAssembly } from './companion-cloud.js';
import { companionProfileFamily } from './companion-profile.js';
import type { HostAssemblyContext, HostAssemblyEvent, HostFamilyAssembly, HostReplyScopeClaim } from './context.js';
import { ghostsFamily } from './ghosts.js';
import { gitGithubFamily } from './git-github.js';
import { gitReviewFamily } from './git-review.js';
import { groupMessageEditFamily } from './group-message-edit.js';
import { imBindingsAssembly } from './im-bindings.js';
import { learnAssembly } from './learn.js';
import { localDbRecordsAssembly } from './local-db-records.js';
import { makerAgentBinariesFamily } from './maker-agent-binaries.js';
import { makerAgentResourceSettingsFamily } from './maker-agent-resource-settings.js';
import { makerAtContextAssembly } from './maker-at-context.js';
import { makerAuxiliaryModelsFamily } from './maker-auxiliary-models.js';
import { makerBackgroundTaskControlAssembly } from './maker-background-task-control.js';
import { makerChatEmbeddingAssembly } from './maker-chat-embedding.js';
import { makerCollaborationSettingsFamily } from './maker-collaboration-settings.js';
import { makerGoalAssembly } from './maker-goal.js';
import { makerInputEditAssembly } from './maker-input-edit.js';
import { makerMessageTurnAssembly } from './maker-message-turn.js';
import { makerProjectAutomationAssembly } from './maker-project-automation.js';
import { makerProviderAuthFamily } from './maker-provider-auth.js';
import { makerSessionLifecycleFamily } from './maker-session-lifecycle.js';
import { makerSessionStopAssembly } from './maker-session-stop.js';
import { makerSubscriptionPoolFamily } from './maker-subscription-pool.js';
import { makerTitlePromptAssembly } from './maker-title-prompt.js';
import { mediaPlanAssembly } from './media-plan.js';
import { modelAccessByokFamily } from './model-access-byok.js';
import { newMakerPreferencesAssembly } from './new-maker-preferences.js';
import { orcaMembersAssembly } from './orca-members.js';
import { orcaWorkerIndexAssembly } from './orca-worker-index.js';
import { ownerLocationResetAssembly } from './owner-location-resets.js';
import { pluginAuthorFamily } from './plugin-author.js';
import { profileFamily } from './profile.js';
import { providerCatalogFamily } from './provider-catalog.js';
import { providerCustomFamily } from './provider-custom.js';
import { remoteSshAssembly } from './remote-ssh.js';
import { sessionActionsFamily } from './session-actions.js';
import { sessionReadsAssembly } from './session-reads.js';
import { sessionTaskSummaryFamily } from './session-task-summary.js';
import { worktreeLifecycleFamily } from './worktree-lifecycle.js';

const families = [
  billingFamily,
  botDirectMessagesAssembly,
  botResourcesFamily,
  companionCloudAssembly,
  companionProfileFamily,
  ghostsFamily,
  gitGithubFamily,
  gitReviewFamily,
  groupMessageEditFamily,
  imBindingsAssembly,
  learnAssembly,
  localDbRecordsAssembly,
  makerAgentBinariesFamily,
  makerAgentResourceSettingsFamily,
  makerAtContextAssembly,
  makerAuxiliaryModelsFamily,
  makerBackgroundTaskControlAssembly,
  makerChatEmbeddingAssembly,
  makerCollaborationSettingsFamily,
  makerGoalAssembly,
  makerInputEditAssembly,
  makerMessageTurnAssembly,
  makerProjectAutomationAssembly,
  makerProviderAuthFamily,
  makerSessionLifecycleFamily,
  makerSessionStopAssembly,
  makerSubscriptionPoolFamily,
  makerTitlePromptAssembly,
  mediaPlanAssembly,
  modelAccessByokFamily,
  newMakerPreferencesAssembly,
  orcaMembersAssembly,
  orcaWorkerIndexAssembly,
  ownerLocationResetAssembly,
  pluginAuthorFamily,
  profileFamily,
  providerCatalogFamily,
  providerCustomFamily,
  remoteSshAssembly,
  sessionActionsFamily,
  sessionReadsAssembly,
  sessionTaskSummaryFamily,
  worktreeLifecycleFamily,
] as const satisfies readonly HostFamilyAssembly[];

export type ManifestFamily = (typeof families)[number];
export const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = families;

export const HOST_INLINE_REPLY_SCOPES: readonly HostReplyScopeClaim[] = [
  BUILTIN_API_KEY_REPLY_SCOPE,
  MAKER_SCHEDULE_READ_REPLY_SCOPE,
  SKILLHUB_WRITE_REPLY_SCOPE,
];

export function createHostReplyScopes(
  ctx: HostAssemblyContext,
  manifest: readonly HostFamilyAssembly[] = HOST_FAMILY_ASSEMBLY,
  inline: readonly HostReplyScopeClaim[] = HOST_INLINE_REPLY_SCOPES,
  families: typeof HOST_IPC_FAMILIES = HOST_IPC_FAMILIES,
): (channel: string) => (() => boolean) | undefined {
  const byChannel = new Map<string, HostReplyScopeClaim>();
  for (const { family, replyChannels, replyScope } of [...manifest, ...inline]) {
    if (replyChannels === undefined && replyScope === undefined) continue;
    if (!replyScope || !Array.isArray(replyChannels) || replyChannels.length === 0) {
      throw new Error(`Host IPC family ${family} must declare a reply scope together with its reply channels`);
    }
    for (const channel of replyChannels) {
      const holder = byChannel.get(channel);
      if (holder) throw new Error(`Host IPC channel ${channel} has two reply scopes (${holder.family}, ${family})`);
      if (!families[family]?.some(entry => entry.channel === channel)) {
        throw new Error(`Host IPC family ${family} claims the reply scope of ${channel}, which is not its channel`);
      }
      byChannel.set(channel, { family, replyChannels, replyScope });
    }
  }
  return channel => byChannel.get(channel)?.replyScope(ctx, channel);
}

export function createHostNativeOwnerEvents(
  manifest: readonly HostFamilyAssembly[] = HOST_FAMILY_ASSEMBLY,
): (event: HostAssemblyEvent) => boolean {
  const byChannel = new Map<string, { family: string; stampedOnly: boolean }>();
  for (const { family, nativeOwnerPushChannels } of manifest) {
    if (nativeOwnerPushChannels === undefined) continue;
    if (!Array.isArray(nativeOwnerPushChannels) || nativeOwnerPushChannels.length === 0) {
      throw new Error(`Host IPC family ${family} declares no native owner push channel`);
    }
    for (const claim of nativeOwnerPushChannels) {
      const channel = typeof claim === 'string' ? claim : claim.channel;
      const holder = byChannel.get(channel);
      if (holder) throw new Error(`Host push channel ${channel} is declared native-owner twice (${holder.family}, ${family})`);
      byChannel.set(channel, { family, stampedOnly: typeof claim !== 'string' });
    }
  }
  return event => {
    if (event.type !== 'plugin_push' || typeof event.channel !== 'string') return false;
    const claim = byChannel.get(event.channel);
    return claim !== undefined && (!claim.stampedOnly || event.ownerStamp !== undefined);
  };
}

export function assembleHostFamilies(
  manifest: readonly HostFamilyAssembly[],
  ctx: HostAssemblyContext,
  into: Record<string, Record<string, HostIpcBinding>> = {},
): Record<string, Record<string, HostIpcBinding>> {
  for (const entry of manifest) {
    if (Object.prototype.hasOwnProperty.call(into, entry.family)) {
      throw new Error(`Host IPC family ${entry.family} is wired twice (again in the assembly manifest)`);
    }
    into[entry.family] = entry.bind(ctx);
  }
  return into;
}

export function assembledResultFields(manifest: readonly HostFamilyAssembly[]): HostIpcResultFields {
  return Object.assign({}, ...manifest.map((entry) => entry.resultFields));
}
