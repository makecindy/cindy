import { providerFastPolicy } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.js';
import type { ProviderShareOwnerViewSources, ProviderShareUsagePricing } from '../../../desktop/src/main/device-link/providerShareOwnerViewCore.js';
import { currentProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { getReferenceModelPricing, readModelPriceOverridesSnapshot } from '../../../desktop/src/main/usage/referenceModelPricingCore.js';
import {
  createProviderShareOwnerLocal,
  type ProviderShareOwnerLocalSources,
  type ProviderShareOwnerLocalViews,
} from '../agent/wave4/providerShareOwnerLocalCore.js';

export type HostProviderShareOwnerState = Omit<ProviderShareOwnerViewSources, 'partyUsage' | 'pricing'> & {
  markActive(ms: number): void;
};

export interface HostProviderShareOwnerLocalDeps {
  share?(): HostProviderShareOwnerState | null;
  gatewayPricing?: ProviderShareUsagePricing['gateway'];
  listProviders?: ProviderShareOwnerLocalSources['listProviders'];
  fastPolicyChanged?: ProviderShareOwnerLocalSources['fastPolicyChanged'];
  captureOwner(): () => void;
  assertCurrent(): void;
}

export function createHostProviderShareOwnerLocal(deps: HostProviderShareOwnerLocalDeps) {
  let last: { state: HostProviderShareOwnerState; views: ProviderShareOwnerLocalViews } | undefined;
  const gateway = deps.gatewayPricing;
  const views = (): ProviderShareOwnerLocalViews | null => {
    const state = deps.share?.() ?? null;
    if (!state || !gateway) return null;
    if (last?.state !== state) {
      last = {
        state,
        views: {
          running: () => state.running(),
          ownedShares: () => state.ownedShares(),
          usageStore: () => state.usageStore(),
          reshares: () => state.reshares(),
          memberNotes: () => state.memberNotes(),
          activeControllers: () => state.activeControllers(),
          memberTokenLimit: (providerId, memberId) => state.memberTokenLimit(providerId, memberId),
          quietRequestIds: () => state.quietRequestIds(),
          watchedRequests: () => state.watchedRequests(),
          deviceName: deviceId => state.deviceName(deviceId),
          markActive: ms => state.markActive(ms),
          partyUsage: () => currentProviderPartyUsageStore(),
          pricing: { gateway, reference: getReferenceModelPricing, overrides: readModelPriceOverridesSnapshot },
        },
      };
    }
    return last.views;
  };
  return createProviderShareOwnerLocal({
    views,
    fastPolicy: { allows: providerId => providerFastPolicy.allows(providerId), save: (...args) => providerFastPolicy.set(...args) },
    ...(deps.listProviders ? { listProviders: deps.listProviders } : {}),
    ...(deps.fastPolicyChanged ? { fastPolicyChanged: deps.fastPolicyChanged } : {}),
    captureOwner: () => deps.captureOwner(),
    assertCurrent: () => deps.assertCurrent(),
  });
}
