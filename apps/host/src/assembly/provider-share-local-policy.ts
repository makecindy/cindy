import type { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { autoRouteIdForProviderReserve } from '../../../desktop/src/main/device-link/providerShareReserveCore.js';
import { readStoredModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { readRemoteAgentLimitsState, saveRemoteAgentLimits } from '../../../desktop/src/main/remote-agent/host/limitsStore.js';
import { sanitizeModelGroupReservePercent } from '../../../desktop/src/shared/modelGroups.js';
import {
  createProviderShareLocalPolicy,
  readableOwnerLimit,
  type ProviderShareLocalPolicySources,
} from '../agent/wave4/providerShareLocalPolicyCore.js';

type PluginEngineEntry = { providerId: string; ghostId?: string; name: string; models: ReadonlyArray<{ id: string; displayName?: string }> };

export interface HostProviderShareLocalPolicyDeps {
  remoteModelAccess: Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'set' | 'setTokenLimit'>
    & Partial<Pick<ReturnType<typeof createRemoteModelAccessStore>, 'setOwnerTokenLimit'>>;
  owner?: ProviderShareLocalPolicySources['owner'];
  capturePolicy?: ProviderShareLocalPolicySources['capturePolicy'];
  pluginEngines(): readonly PluginEngineEntry[];
  captureOwner(): () => void;
  assertCurrent(): void;
  usage?: ProviderShareLocalPolicySources['usage'];
  members?: ProviderShareLocalPolicySources['members'];
  listProviders?: ProviderShareLocalPolicySources['listProviders'];
  shareLabel?: ProviderShareLocalPolicySources['shareLabel'];
  afterSaved?: ProviderShareLocalPolicySources['afterSaved'];
}

export function createHostProviderShareLocalPolicy(deps: HostProviderShareLocalPolicyDeps) {
  const access = deps.remoteModelAccess;
  return createProviderShareLocalPolicy({
    limits: { read: readRemoteAgentLimitsState, save: (value, check) => saveRemoteAgentLimits(value, check) },
    ...(deps.usage ? { usage: deps.usage } : {}),
    ...(deps.owner ? { owner: deps.owner } : {}),
    ...(deps.capturePolicy ? { capturePolicy: deps.capturePolicy } : {}),
    access: {
      readOwnerLimit: providerId => readableOwnerLimit(access.read(providerId)),
      ...(access.setOwnerTokenLimit ? { setOwnerLimit: access.setOwnerTokenLimit.bind(access) } : {}),
      read: (providerId, memberId) => access.read(providerId, memberId),
      readInheritedReserve: (providerId, context) => {
        const autoRouteId = autoRouteIdForProviderReserve(
          providerId,
          context?.provider,
          context?.pluginEngine ? { providerId: context.pluginEngine.providerId, ghostId: context.pluginEngine.ghostId ?? '', name: context.pluginEngine.name } : undefined,
        );
        if (!autoRouteId) return 0;
        try {
          return sanitizeModelGroupReservePercent(readStoredModelGroupsConfig().autoReservePercent?.[autoRouteId]) ?? 0;
        } catch {
          return 0;
        }
      },
      save: (providerId, models, memberId, assertScope, memberBudget, assertOwner, shareReservePercent) =>
        access.set(providerId, models, memberId, assertScope, memberBudget, assertOwner, shareReservePercent),
      readLimit: (providerId, memberId) => access.read(providerId, memberId).memberTokenLimit,
      setLimit: (providerId, memberId, tokenLimit, assertScope, assertOwner) =>
        access.setTokenLimit(providerId, memberId, tokenLimit, assertScope, assertOwner),
    },
    ...(deps.members ? { members: deps.members } : {}),
    ...(deps.listProviders ? { listProviders: deps.listProviders } : {}),
    ...(deps.shareLabel ? { shareLabel: deps.shareLabel } : {}),
    ...(deps.afterSaved ? { afterSaved: deps.afterSaved } : {}),
    pluginEngine: providerId => deps.pluginEngines().find(entry => entry.providerId === providerId),
    captureOwner: () => deps.captureOwner(),
    assertCurrent: () => deps.assertCurrent(),
  });
}
