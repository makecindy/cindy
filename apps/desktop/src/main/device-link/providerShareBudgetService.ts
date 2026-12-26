import type {
  ProviderShareMemberBudget,
  ProviderShareMemberTokenLimit,
  ProviderShareMemberTokenLimitStatus,
} from '../../shared/providerShareBudget.js';
import {
  memberBudgetStatus,
  memberTokenLimitStatus,
  type MemberTokenSnapshot,
} from './providerShareBudgetCalculation.js';
import { unifiedModelKeyId } from '@cindy/model-providers';

const matches = (models: string[], model: string) => models.some(id => unifiedModelKeyId(id) === unifiedModelKeyId(model));

export function createMemberBudgetService(deps: {
  readPolicy(providerId: string, memberId: string): ProviderShareMemberBudget | null;
  readTokenLimit?(providerId: string, memberId: string): ProviderShareMemberTokenLimit | null;
  readUsage(providerId: string, memberId: string): MemberTokenSnapshot;
  readUsage30d?(providerId: string, memberId: string): MemberTokenSnapshot;
  modelAvailable(providerId: string, memberId: string, model: string): boolean;
}) {
  function status(providerId: string, memberId: string, preview = false) {
    const policy = deps.readPolicy(providerId, memberId)
      ?? (preview ? { basis: 'member-input-output-7d' as const, enabled: false, recommendedModel: null, rules: [] } : null);
    if (!policy) return null;
    const result = memberBudgetStatus(deps.readUsage(providerId, memberId), policy);
    const recommended = result.recommendedModel;
    if (recommended && (!deps.modelAvailable(providerId, memberId, recommended)
      || result.rules.some(rule => matches(rule.models, recommended) && rule.wouldBlock))) result.recommendedModel = null;
    return result;
  }
  function tokenLimitStatus(providerId: string, memberId: string): ProviderShareMemberTokenLimitStatus | null {
    if (!deps.readUsage30d) return null;
    const policy = deps.readTokenLimit?.(providerId, memberId) ?? null;
    return memberTokenLimitStatus(deps.readUsage30d(providerId, memberId), policy);
  }
  function tokenLimitAllows(providerId: string, memberId?: string): boolean {
    if (!memberId) return true;
    try {
      const policy = deps.readTokenLimit?.(providerId, memberId) ?? null;
      if (!policy?.enabled) return true;
      return tokenLimitStatus(providerId, memberId)?.blocked === false;
    } catch { return false; }
  }
  function tokenLimitDenial(providerId: string, memberId?: string) {
    if (tokenLimitAllows(providerId, memberId)) return null;
    return {
      code: 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
      message: '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.',
    };
  }
  function assertTokenLimitAllowed(providerId: string, memberId?: string): void {
    const error = tokenLimitDenial(providerId, memberId);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
  }
  function modelBudgetAllows(providerId: string, model: string, memberId?: string): boolean {
    if (!memberId) return true;
    try {
      const policy = deps.readPolicy(providerId, memberId);
      if (!policy?.enabled || !policy.rules.some(rule => matches(rule.models, model))) return true;
      return status(providerId, memberId)?.rules.find(rule => matches(rule.models, model))?.blocked === false;
    } catch { return false; }
  }
  function allows(providerId: string, model: string, memberId?: string): boolean {
    return tokenLimitAllows(providerId, memberId) && modelBudgetAllows(providerId, model, memberId);
  }
  function denial(providerId: string, model: string, memberId?: string) {
    const tokenDenial = tokenLimitDenial(providerId, memberId);
    if (tokenDenial) return tokenDenial;
    if (modelBudgetAllows(providerId, model, memberId)) return null;
    return { code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
      message: '[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] This model is paused by your shared-provider model limit. Choose another available model; check your usage in Remote & Sharing.' };
  }
  function assertAllowed(providerId: string, model: string, memberId?: string): void {
    const error = denial(providerId, model, memberId);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
  }
  return { status, tokenLimitStatus, tokenLimitAllows, tokenLimitDenial, assertTokenLimitAllowed, allows, denial, assertAllowed };
}
