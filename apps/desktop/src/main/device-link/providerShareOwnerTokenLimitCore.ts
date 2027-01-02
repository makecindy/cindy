import { OWNER_TOKEN_LIMIT_UNREADABLE, type ProviderShareMemberTokenLimit } from '../../shared/providerShareBudget.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { memberTokenLimitStatus } from './providerShareBudgetCalculation.js';

export interface OwnerTokenLimitRule {
  ownerTokenLimit?: ProviderShareMemberTokenLimit | null;
  ownerTokenLimitUnreadable?: true;
}

export function createOwnerTokenLimit(sources: {
  readRule(providerId: string): OwnerTokenLimitRule;
  readUsage(providerId: string): Parameters<typeof memberTokenLimitStatus>[0];
}) {
  function policy(providerId: string) {
    const rule = sources.readRule(providerId);
    if (rule.ownerTokenLimitUnreadable) throwIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
    return rule.ownerTokenLimit ?? null;
  }
  function status(providerId: string) {
    const limit = policy(providerId);
    return memberTokenLimitStatus(sources.readUsage(providerId), limit);
  }
  const allows = (providerId: string): boolean => !policy(providerId)?.enabled || status(providerId).blocked === false;
  function denial(providerId: string) {
    if (allows(providerId)) return null;
    return { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED', message: '[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.' };
  }
  function assertAllowed(providerId: string): void {
    const error = denial(providerId);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
  }
  return { status, allows, denial, assertAllowed };
}
