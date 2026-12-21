import { createMemberBudgetService } from '../../../desktop/src/main/device-link/providerShareBudgetService.js';
import {
  createProviderShareGroupQuotaReader, type ProviderShareGroupQuotaSources,
} from '../../../desktop/src/main/device-link/providerShareGroupQuotaCore.js';
import {
  readProviderShareUsageHistory, type ProviderShareUsagePricing,
} from '../../../desktop/src/main/device-link/providerShareOwnerViewCore.js';
import type { ProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  createProviderShareOwnerAccessCore, type OwnerAccessScope,
} from '../agent/wave4/providerShareOwnerAccessCore.js';

export interface HostShareInsightsSources {
  owner(): { displayName: string; avatarUrl: string | null };
  visibility: { read(providerId: string): { quota: boolean; usage: boolean; revision: number } };
  quota: ProviderShareGroupQuotaSources;
  usage: ProviderShareUsageStore;
  partyUsage: ProviderPartyUsageStore;
  pricing: ProviderShareUsagePricing;
  modelAvailable(providerId: string, model: string): boolean;
}

export interface HostShareOwnerAccessScope extends Omit<OwnerAccessScope, 'models' | 'insights'> {
  models: Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'allows'>;
  insights?: HostShareInsightsSources;
}

function assembleInsights(
  scope: HostShareOwnerAccessScope,
  inputs: HostShareInsightsSources,
  current: () => boolean,
): OwnerAccessScope['insights'] {
  const { lifecycle, models } = scope;
  const { usage, quota, pricing, visibility, partyUsage } = inputs;
  if (!inputs.owner || !inputs.modelAvailable || !visibility?.read ||
    !usage?.preload || !usage.history || !usage.memberTokenSnapshot || !partyUsage?.history ||
    !pricing?.gateway || !pricing.reference || !pricing.overrides ||
    !quota?.quotaAccounts?.reader || !quota.quotaAccounts.accounts || !quota.quotaAccounts.captureScope ||
    !quota.readGroup || !quota.remoteAccounts) return undefined;
  const shares = () => lifecycle.loaded() ?? throwIpcError('PERMISSION_DENIED', 'Share snapshot unavailable');
  const readWindow = (providerId: string, memberId: string, days: 7 | 30) => {
    const ids = shares().filter(share => share.providerId === providerId &&
      share.members.some(member => member.memberId === memberId)).map(share => share.shareId);
    if (!ids.length) throwIpcError('PERMISSION_DENIED', 'Share member unavailable');
    return usage.memberTokenSnapshot(new Set(ids), providerId, memberId, Date.now(), days);
  };
  const budget = createMemberBudgetService({
    readPolicy: (provider, member) => models.read(provider, member).memberBudget,
    readTokenLimit: (provider, member) => models.read(provider, member).memberTokenLimit,
    readUsage: (provider, member) => readWindow(provider, member, 7),
    readUsage30d: (provider, member) => readWindow(provider, member, 30),
    modelAvailable: (provider, member, model) =>
      inputs.modelAvailable(provider, model) && models.allows(provider, model, member),
  });
  const views = {
    pricing,
    running: current,
    ownedShares: shares,
    partyUsage: () => partyUsage,
    usageStore: () => usage,
    deviceName: () => null,
  };
  return {
    visibility: provider => visibility.read(provider),
    owner: () => inputs.owner(),
    history: provider => readProviderShareUsageHistory(views, provider),
    quota: createProviderShareGroupQuotaReader(quota),
    budget: async (provider, member) => budget.status(provider, member),
    async tokenLimit(provider, member) {
      const assertOwner = scope.captureOwner();
      await usage.preload();
      assertOwner();
      if (!current()) throwIpcError('PERMISSION_DENIED', 'Share scope changed');
      return budget.tokenLimitStatus(provider, member);
    },
  };
}

export function createHostProviderShareOwnerAccess(live: () => HostShareOwnerAccessScope | null) {
  let active: HostShareOwnerAccessScope | null = null;
  let bound: OwnerAccessScope | null = null;
  return createProviderShareOwnerAccessCore(() => {
    const scope = live();
    if (!scope) {
      active = null;
      bound = null;
      return null;
    }
    if (scope !== active) {
      const current = () => live() === scope;
      const insights = scope.insights && assembleInsights(scope, scope.insights, current);
      bound = {
        lifecycle: scope.lifecycle,
        scopeKey: () => scope.scopeKey(),
        policyRevision: () => scope.policyRevision(),
        captureOwner: () => scope.captureOwner(),
        remoteControlEnabled: () => scope.remoteControlEnabled(),
        models: scope.models,
        ...(scope.plugin ? { plugin: scope.plugin } : {}),
        ...(insights ? { insights } : {}),
      };
      active = scope;
    }
    return bound;
  });
}
