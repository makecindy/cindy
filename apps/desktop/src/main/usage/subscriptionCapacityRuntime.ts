/**
 * Local subscription turn attribution + canonical USD resolution for capacity estimation.
 *
 * Re-exports the lightweight quota observer / reader surface from `subscriptionCapacityQuota.ts`
 * and adds turn-usage pricing attribution (which consults `referenceModelPricingCore.ts` for ACP
 * models that do not report `usagePrice`).
 */
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  capacityShortPoolKey,
  computeWeightedEffectiveTokens,
} from '@cindy/maker-shared/subscription-capacity';

import { getModelPriceQuote } from '../../shared/modelPriceQuote.js';
import { type ModelPriceQuote, type RegionalMoney } from '../../shared/regionalMoney.js';
import { usdToCnyRate } from '../../shared/usdCnyRate.js';
import { CHATGPT_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { parsePluginEngineProviderId } from '../plugin-engine-accounts/ids.js';
import { accountProviderId } from '../subscription-accounts/placement.js';
import { readCachedSubscriptionPoolUsage } from '../subscription-accounts/runtime.js';
import { peekCodexAccountUsageSnapshot } from '../usageBroadcaster.js';
import { getReferenceModelPricing, getSubscriptionDirectValuePrice } from './referenceModelPricingCore.js';
import {
  codexCapacityAccountKey,
  getSubscriptionCapacityStore,
  releaseRecordedCapacityTurn,
  resolveCapacityTurnAccount,
  resolveObservedPluginCapacityPool,
  selectCodexGenericCapacityBucket,
  extractCodexCapacityWindows,
  type CapacityTurnAccount,
} from './subscriptionCapacityQuota.js';
import type { SubscriptionCapacityStore } from './subscriptionCapacityStore.js';
import {
  computePriceQuoteTurnMoney,
  normalizeModelIdForPricing,
  type TurnTokenDeltas,
} from './turnCostCalculator.js';

export * from './subscriptionCapacityQuota.js';

export interface SubscriptionCapacityTurnSignal {
  sessionId: string;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  providerId: string | null;
  model: string;
  /** Distinguishes subscription turns from paid BYOK `provider-api` turns. */
  billingRoute?: 'subscription' | 'provider-api' | 'cindy';
  /** Precomputed API-equivalent turn money if available (USD or CNY). */
  money?: RegionalMoney | null;
  /** Token deltas for both token tracking and ACP reference USD fallback pricing. */
  tokens: TurnTokenDeltas;
  atMs?: number;
}

const REFERENCE_PROVIDER_SCAN_ORDER = [
  'google',
  'anthropic',
  'openai',
  'xai',
  'zhipu',
  'moonshot',
  'deepseek',
] as const;

export function resolveTurnCanonicalUsd(signal: SubscriptionCapacityTurnSignal): number {
  if (signal.money && Number.isFinite(signal.money.amount) && signal.money.amount > 0) {
    return signal.money.currency === 'CNY'
      ? signal.money.amount / usdToCnyRate()
      : signal.money.amount;
  }
  const totalTokens =
    signal.tokens.inputTokens +
    signal.tokens.outputTokens +
    signal.tokens.cacheReadTokens +
    signal.tokens.cacheCreateTokens;
  if (totalTokens <= 0) return 0;

  const quote = lookupPublicReferencePriceQuote(signal.model, signal.providerId);
  if (!quote) return 0;
  const computed = computePriceQuoteTurnMoney(signal.tokens, quote);
  if (!computed || !(computed.amount > 0)) return 0;
  return computed.currency === 'CNY'
    ? computed.amount / usdToCnyRate()
    : computed.amount;
}

function modelIdCandidates(rawModel: string): string[] {
  const normalized = normalizeModelIdForPricing(rawModel);
  if (!normalized || normalized === 'unknown') return [];
  const candidates = new Set<string>([normalized]);
  const slashIndex = normalized.lastIndexOf('/');
  if (slashIndex > 0 && slashIndex < normalized.length - 1) {
    candidates.add(normalized.slice(slashIndex + 1));
  }
  for (const candidate of [...candidates]) {
    const undated = candidate.replace(/-\d{8}$/, '');
    if (undated !== candidate) candidates.add(undated);
    const withoutEffort = candidate.replace(/-(?:thinking|high|medium|low)$/i, '');
    if (withoutEffort !== candidate) candidates.add(withoutEffort);
  }
  return [...candidates];
}

function lookupPublicReferencePriceQuote(
  rawModel: string,
  providerId: string | null,
): ModelPriceQuote | undefined {
  const candidates = modelIdCandidates(rawModel);
  if (candidates.length === 0) return undefined;
  let pricing: ReturnType<typeof getReferenceModelPricing> | null | undefined;
  try {
    pricing = getReferenceModelPricing();
  } catch {
    return undefined;
  }
  if (!pricing || typeof pricing !== 'object') return undefined;
  const providerOrder: string[] = [];
  if (providerId && providerId !== 'xd' && !parsePluginEngineProviderId(providerId)) {
    providerOrder.push(providerId);
  }
  for (const id of REFERENCE_PROVIDER_SCAN_ORDER) {
    if (!providerOrder.includes(id)) providerOrder.push(id);
  }
  for (const id of Object.keys(pricing)) {
    if (id !== 'xd' && !providerOrder.includes(id)) providerOrder.push(id);
  }

  for (const candidate of candidates) {
    const direct = getSubscriptionDirectValuePrice(candidate, undefined, pricing);
    if (direct) return direct;
    for (const provider of providerOrder) {
      const quote = getModelPriceQuote(pricing, provider, candidate);
      if (quote) return quote;
    }
  }
  return undefined;
}

function resolvePluginPoolKey(
  scopeKey: string,
  providerId: string,
  model: string,
  nowMs: number,
  store: SubscriptionCapacityStore,
): { poolKey: string; poolLabel?: string } | null {
  const observed = resolveObservedPluginCapacityPool(scopeKey, model, nowMs);
  if (observed !== undefined) return observed;
  const existing = store.readPoolRecords(scopeKey);
  if (existing.length === 1) {
    return { poolKey: existing[0]!.poolKey, poolLabel: existing[0]!.poolLabel };
  }
  const lower = model.toLowerCase();
  if (isAntigravityProviderId(providerId)) {
    if (lower.includes('gemini')) {
      return { poolKey: capacityGroupPoolKey('Gemini'), poolLabel: 'Gemini' };
    }
    if (
      lower.includes('claude') ||
      lower.includes('gpt') ||
      /(?:^|[/-])o[134](?:$|[/-])/.test(lower)
    ) {
      return { poolKey: capacityGroupPoolKey('Claude & GPT'), poolLabel: 'Claude & GPT' };
    }
  }
  return { poolKey: CAPACITY_WEEKLY_POOL_KEY };
}

function activePoolKeysOrWeekly(
  scopeKey: string,
  store: SubscriptionCapacityStore,
): Array<{ poolKey: string; poolLabel?: string }> {
  const existing = store.readPoolRecords(scopeKey).filter((record) => record.active !== null);
  if (existing.length > 0) {
    return existing.map((record) => ({
      poolKey: record.poolKey,
      ...(record.poolLabel ? { poolLabel: record.poolLabel } : {}),
    }));
  }
  return [{ poolKey: CAPACITY_WEEKLY_POOL_KEY }];
}

function resolveCodexTurnTarget(
  account: Extract<CapacityTurnAccount, { family: 'codex' }>,
  model: string,
  agentKind: SubscriptionCapacityTurnSignal['agentKind'],
  nowMs: number,
) {
  const { accountId, providerId, ownAccount } = account;
  // An account's quota is cached under the provider it is placed in. A task on another provider's
  // account runs on the built-in route ('openai'), which may itself be disconnected; reading
  // through that route found nothing and dropped the turn.
  const native = readCachedSubscriptionPoolUsage(accountProviderId('openai', accountId), accountId)?.codex;
  const legacy = native || accountId !== ownAccount ? null : peekCodexAccountUsageSnapshot(providerId);
  const usage = native ?? legacy;
  const modelId = model.startsWith(CHATGPT_MODEL_PREFIX) ? model.slice(CHATGPT_MODEL_PREFIX.length) : model;
  const bucket = native || agentKind === 'codex'
    ? selectCodexGenericCapacityBucket(usage, modelId, nowMs)
    : legacy?.webSnapshot;
  const poolKeys = extractCodexCapacityWindows(bucket, nowMs, { includeShort: true }).map(({ poolKey }) => ({ poolKey }));
  return poolKeys.length > 0 ? { accountScopeKey: codexCapacityAccountKey(accountId), poolKeys } : null;
}

function resolveTurnTarget(
  signal: SubscriptionCapacityTurnSignal,
  nowMs: number,
  store: SubscriptionCapacityStore,
): { accountScopeKey: string; poolKeys: Array<{ poolKey: string; poolLabel?: string }> } | null {
  const model = signal.model?.trim() || '';
  const account = resolveCapacityTurnAccount(signal);
  if (!account) return null;

  if (account.family === 'plugin') {
    const scopeKey = account.accountScopeKey;
    const pool = resolvePluginPoolKey(scopeKey, account.pluginProviderId, model, nowMs, store);
    if (!pool) return null;
    const poolKeys: Array<{ poolKey: string; poolLabel?: string }> = [pool];
    const shortKey = capacityShortPoolKey(pool.poolKey);
    if (shortKey !== pool.poolKey && store.readPoolRecords(scopeKey).some((rec) => rec.poolKey === shortKey && rec.active !== null)) {
      poolKeys.push({ poolKey: shortKey, ...(pool.poolLabel ? { poolLabel: pool.poolLabel } : {}) });
    }
    return { accountScopeKey: scopeKey, poolKeys };
  }
  if (account.family === 'codex') return resolveCodexTurnTarget(account, model, signal.agentKind, nowMs);
  return {
    accountScopeKey: account.accountScopeKey,
    poolKeys: activePoolKeysOrWeekly(account.accountScopeKey, store),
  };
}

export function recordSubscriptionCapacityTurn(
  signal: SubscriptionCapacityTurnSignal,
  store: SubscriptionCapacityStore = getSubscriptionCapacityStore(),
): boolean {
  try {
    if (isAppSessionBoundaryPending()) return false;
    const atMs = signal.atMs ?? Date.now();
    const totalTokens =
      Math.max(0, signal.tokens.inputTokens) +
      Math.max(0, signal.tokens.outputTokens) +
      Math.max(0, signal.tokens.cacheReadTokens) +
      Math.max(0, signal.tokens.cacheCreateTokens);
    const weightedTokens = computeWeightedEffectiveTokens(signal.tokens);
    const usd = resolveTurnCanonicalUsd(signal);
    if (usd <= 0 && totalTokens <= 0 && weightedTokens <= 0) return false;

    const target = resolveTurnTarget(signal, atMs, store);
    if (!target) return false;

    let recorded = false;
    for (const pool of target.poolKeys) {
      if (
        store.recordTurn({
          accountScopeKey: target.accountScopeKey,
          poolKey: pool.poolKey,
          ...(pool.poolLabel ? { poolLabel: pool.poolLabel } : {}),
          usd,
          tokens: totalTokens,
          cacheReadTokens: Math.max(0, signal.tokens.cacheReadTokens),
          weightedTokens,
          atMs,
        })
      ) {
        recorded = true;
      }
    }
    return recorded;
  } catch {
    return false;
  } finally {
    releaseRecordedCapacityTurn(signal.sessionId);
  }
}
