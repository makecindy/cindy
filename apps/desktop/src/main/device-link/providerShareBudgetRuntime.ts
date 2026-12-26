import { OWNER_TOKEN_LIMIT_UNREADABLE } from '../../shared/providerShareBudget.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getProviderShareHostSnapshot } from './providerShareHost.js';
import { getProviderShareUsageStore, providerUsageLocalDay, providerShareUsageWindowStart } from './providerShareUsageStore.js';
import { currentProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { createMemberBudgetService } from './providerShareBudgetService.js';
import { memberTokenLimitStatus } from './providerShareBudgetCalculation.js';
import { throwIpcError } from '../utils/ipcValidate.js';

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
function readOwnerTokenLimitPolicy(providerId: string) {
  const rule = remoteModelAccess.read(providerId);
  if (rule.ownerTokenLimitUnreadable) throwIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
  return rule.ownerTokenLimit;
}
export function readOwnerTokenLimitStatus(providerId: string) {
  const policy = readOwnerTokenLimitPolicy(providerId);
  return memberTokenLimitStatus(readOwnerUsageWindow(providerId, 30), policy);
}
export function ownerTokenLimitAllows(providerId: string): boolean {
  const policy = readOwnerTokenLimitPolicy(providerId);
  return !policy?.enabled || readOwnerTokenLimitStatus(providerId).blocked === false;
}
export function ownerTokenLimitDenial(providerId: string) {
  if (ownerTokenLimitAllows(providerId)) return null;
  return { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED', message: '[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.' };
}
export function assertOwnerTokenLimit(providerId: string): void {
  const error = ownerTokenLimitDenial(providerId);
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
}
export async function memberBudgetAllows(providerId: string, model: string, memberId?: string): Promise<boolean> {
  return service.allows(providerId, model, memberId);
}
