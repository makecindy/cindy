/**
 * Registry families assembled from their own module (assembly/<family>.ts), one line each, sorted
 * by family name. ipc-bindings/index.ts merges them with the families still wired inline in
 * main.ts; every family of HOST_IPC_FAMILIES is in exactly one of the two (ipc-route.test.mjs).
 *
 * Reply scopes are registered, never chained in main.ts: a manifest family claims its channels on
 * its own entry, and a family still wired inline adds its claim to HOST_INLINE_REPLY_SCOPES.
 */

import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';
import { BUILTIN_API_KEY_REPLY_SCOPE } from '../ipc-bindings/builtin-api-key.js';
import { REMOTE_SSH_REPLY_SCOPE } from '../ipc-bindings/remote-ssh.js';
import { SKILLHUB_WRITE_REPLY_SCOPE } from '../ipc-bindings/skillhub-reply-scope.js';
import { gitGithubFamily } from './git-github.js';
import type { HostAssemblyContext, HostAssemblyEvent, HostFamilyAssembly, HostReplyScopeClaim } from './context.js';
import { imBindingsAssembly } from './im-bindings.js';
import { makerAuxiliaryModelsFamily } from './maker-auxiliary-models.js';
import { makerGoalAssembly } from './maker-goal.js';
import { makerProviderAuthFamily } from './maker-provider-auth.js';
import { providerCustomFamily } from './provider-custom.js';

export const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = [
  gitGithubFamily, imBindingsAssembly, makerAuxiliaryModelsFamily, makerGoalAssembly, makerProviderAuthFamily, providerCustomFamily,
];

/** Reply scopes of families still wired inline in main.ts, one line each. */
export const HOST_INLINE_REPLY_SCOPES: readonly HostReplyScopeClaim[] = [
  BUILTIN_API_KEY_REPLY_SCOPE,
  REMOTE_SSH_REPLY_SCOPE,
  SKILLHUB_WRITE_REPLY_SCOPE,
];

/**
 * The route's captureReplyScope: the scope registered for the channel, captured with `ctx`, or
 * undefined for a channel no family claims. A channel claimed twice or outside the claiming family,
 * and a scope or channels declared without the other (or an empty channel list), are startup errors.
 */
export function createHostReplyScopes(
  ctx: HostAssemblyContext,
  manifest: readonly HostFamilyAssembly[] = HOST_FAMILY_ASSEMBLY,
  inline: readonly HostReplyScopeClaim[] = HOST_INLINE_REPLY_SCOPES,
): (channel: string) => (() => boolean) | undefined {
  const byChannel = new Map<string, HostReplyScopeClaim>();
  for (const { family, replyChannels, replyScope } of [...manifest, ...inline]) {
    // Checked at startup as well as by the types: a manifest built loosely (`as`, plain JS) cannot
    // keep a scope whose channels are missing, which would silently drop the final reply check.
    if (replyChannels === undefined && replyScope === undefined) continue;
    if (!replyScope || !Array.isArray(replyChannels) || replyChannels.length === 0) {
      throw new Error(`Host IPC family ${family} must declare a reply scope together with its reply channels`);
    }
    for (const channel of replyChannels) {
      const holder = byChannel.get(channel);
      if (holder) throw new Error(`Host IPC channel ${channel} has two reply scopes (${holder.family}, ${family})`);
      if (!HOST_IPC_FAMILIES[family]?.some(entry => entry.channel === channel)) {
        throw new Error(`Host IPC family ${family} claims the reply scope of ${channel}, which is not its channel`);
      }
      byChannel.set(channel, { family, replyChannels, replyScope });
    }
  }
  return channel => byChannel.get(channel)?.replyScope(ctx, channel);
}

/**
 * The event stream's requiresNativeOwnerEvent: true for a `plugin_push` on a channel a manifest
 * family declared in nativeOwnerPushChannels. A channel declared twice, or an empty declaration,
 * is a startup error.
 */
export function createHostNativeOwnerEvents(
  manifest: readonly HostFamilyAssembly[] = HOST_FAMILY_ASSEMBLY,
): (event: HostAssemblyEvent) => boolean {
  const byChannel = new Map<string, string>();
  for (const { family, nativeOwnerPushChannels } of manifest) {
    if (nativeOwnerPushChannels === undefined) continue;
    if (!Array.isArray(nativeOwnerPushChannels) || nativeOwnerPushChannels.length === 0) {
      throw new Error(`Host IPC family ${family} declares no native owner push channel`);
    }
    for (const channel of nativeOwnerPushChannels) {
      const holder = byChannel.get(channel);
      if (holder) throw new Error(`Host push channel ${channel} is declared native-owner twice (${holder}, ${family})`);
      byChannel.set(channel, family);
    }
  }
  return event => event.type === 'plugin_push' && typeof event.channel === 'string' && byChannel.has(event.channel);
}

/** Adds each manifest family's bindings to `into`; a family already there is a startup error. */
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
