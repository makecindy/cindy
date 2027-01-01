import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getProviderShareHostSnapshot } from './providerShareHost.js';
import { getProviderShareUsageStore, providerUsageLocalDay, providerShareUsageWindowStart } from './providerShareUsageStore.js';
import { currentProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { createMemberBudgetService } from './providerShareBudgetService.js';
import { createOwnerTokenLimit } from './providerShareOwnerTokenLimitCore.js';

export { supportsMemberBudget } from './providerShareModelAccessCore.js';

function readMemberUsageWindow(providerId: string, memberId: string, days: 7 | 30) {
  const shares = getProviderShareHostSnapshot().filter(share => share.providerId === providerId
    && share.members.some(member => member.memberId === memberId));
  const now = Date.now();
  const date = new Date(now);
  const snapshot = getProviderShareUsageStore()?.memberTokenSnapshot(new Set(shares.map(share => share.shareId)), providerId, memberId, now, days)
    ?? { available: false, models: [], windowStart: providerShareUsageWindowStart(days, now),
      windowEnd: providerUsageLocalDay(now), nextWindowAt: new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime() };
  if (!shares.length) snapshot.available = false;
  return snapshot;
}

function readOwnerUsageWindow(providerId: string, days: 7 | 30) {
  return currentProviderPartyUsageStore().tokenSnapshot(providerId, days);
}

const service = createMemberBudgetService({
  readPolicy: (providerId, memberId) => remoteModelAccess.read(providerId, memberId).memberBudget,
  readTokenLimit: (providerId, memberId) => remoteModelAccess.read(providerId, memberId).memberTokenLimit,
  readUsage: (providerId, memberId) => readMemberUsageWindow(providerId, memberId, 7),
  readUsage30d: (providerId, memberId) => readMemberUsageWindow(providerId, memberId, 30),
  modelAvailable(providerId, memberId, model) {
    const provider = getActiveCatalog().providers.find(item => item.id === providerId);
    return Object.values(provider?.models ?? {}).some(models => models?.some(item => item.id === model && !item.disabled))
      && remoteModelAccess.allows(providerId, model, memberId);
  },
});
export const readMemberBudgetStatus = service.status;
export const readMemberTokenLimitStatus = service.tokenLimitStatus;
export const memberTokenLimitAllows = service.tokenLimitAllows;
export const memberTokenLimitDenial = service.tokenLimitDenial;
export const assertMemberTokenLimit = service.assertTokenLimitAllowed;
export const memberBudgetAllowsCached = service.allows;
export const memberBudgetDenial = service.denial;
export const assertMemberBudget = service.assertAllowed;
const ownerTokenLimit = createOwnerTokenLimit({
  readRule: providerId => remoteModelAccess.read(providerId),
  readUsage: providerId => readOwnerUsageWindow(providerId, 30),
});
export const readOwnerTokenLimitStatus = ownerTokenLimit.status;
export const ownerTokenLimitAllows = ownerTokenLimit.allows;
export const ownerTokenLimitDenial = ownerTokenLimit.denial;
export const assertOwnerTokenLimit = ownerTokenLimit.assertAllowed;
export async function memberBudgetAllows(providerId: string, model: string, memberId?: string): Promise<boolean> {
  return service.allows(providerId, model, memberId);
}
