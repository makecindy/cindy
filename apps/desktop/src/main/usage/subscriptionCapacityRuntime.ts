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
import { USD_TO_CNY_FIXED_RATE, type ModelPriceQuote, type RegionalMoney } from '../../shared/regionalMoney.js';
import { CHATGPT_MODEL_PREFIX, isExclusiveXaiModelId, XAI_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import { parsePluginEngineProviderId } from '../plugin-engine-accounts/ids.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { readCachedSubscriptionPoolUsage } from '../subscription-accounts/runtime.js';
import { readAccountBinding } from '../subscription-accounts/store.js';
import { peekCodexAccountUsageSnapshot } from '../usageBroadcaster.js';
import { getReferenceModelPricing, getSubscriptionDirectValuePrice } from './referenceModelPricingCore.js';
import { readVerifiedCodingPlanKeyDigest } from '../maker-host/provider-account-usage.js';
import {
  claudeCapacityAccountKey,
  codexCapacityAccountKey,
  codingPlanCapacityAccountKey,
  getSubscriptionCapacityStore,
  pluginCapacityAccountKey,
  xaiCapacityAccountKey,
  resolveObservedPluginCapacityPool,
  resolveLocalPluginAccountId,
  resolveLocalSubscriptionAccountId,
  selectCodexGenericCapacityBucket,
  extractCodexCapacityWindows,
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
      ? signal.money.amount / USD_TO_CNY_FIXED_RATE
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
    ? computed.amount / USD_TO_CNY_FIXED_RATE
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

function resolveCodexTurnTarget(providerId: string, accountId: string, ownAccount: string, model: string, agentKind: SubscriptionCapacityTurnSignal['agentKind'], nowMs: number) {
  const native = readCachedSubscriptionPoolUsage(providerId, accountId)?.codex;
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
  const providerId = signal.providerId;
  const model = signal.model?.trim() || '';
  const isProviderApi = signal.billingRoute === 'provider-api';

  const pluginRef = parsePluginEngineProviderId(providerId);
  if (pluginRef) {
    if (isProviderApi) return null;
    const accountId = resolveLocalPluginAccountId(pluginRef, signal.sessionId);
    if (!accountId) return null;
    const scopeKey = pluginCapacityAccountKey(pluginRef.engineKey, accountId);
    const pool = resolvePluginPoolKey(scopeKey, pluginRef.providerId, model, nowMs, store);
    if (!pool) return null;
    const poolKeys: Array<{ poolKey: string; poolLabel?: string }> = [pool];
    const shortKey = capacityShortPoolKey(pool.poolKey);
    if (shortKey !== pool.poolKey && store.readPoolRecords(scopeKey).some((rec) => rec.poolKey === shortKey && rec.active !== null)) {
      poolKeys.push({ poolKey: shortKey, ...(pool.poolLabel ? { poolLabel: pool.poolLabel } : {}) });
    }
    return { accountScopeKey: scopeKey, poolKeys };
  }

  const poolRef = resolveSubscriptionPoolProvider(providerId);
  if (poolRef) {
    // Paid BYOK Anthropic/OpenAI API-key turns must never pollute subscription pools.
    if (isProviderApi) return null;
    const accountId = resolveLocalSubscriptionAccountId(poolRef, signal.sessionId);
    if (!accountId) return null;
    if (poolRef.kind === 'openai') return resolveCodexTurnTarget(poolRef.providerId, accountId, poolRef.ownAccount ?? 'default', model, signal.agentKind, nowMs);
    const scopeKey = claudeCapacityAccountKey(accountId);
    return {
      accountScopeKey: scopeKey,
      poolKeys: activePoolKeysOrWeekly(scopeKey, store),
    };
  }

  const implicitSubscription = !providerId || providerId === 'xd';
  if ((implicitSubscription && model.startsWith(CHATGPT_MODEL_PREFIX)) || (signal.agentKind === 'codex' && !providerId)) {
    if (isProviderApi) return null;
    const binding = readAccountBinding(`task:${signal.sessionId}`, 'openai');
    return resolveCodexTurnTarget('openai', binding?.accountId ?? 'default', 'default', model, signal.agentKind, nowMs);
  }
  const xaiProviderId = providerId && isXaiSubscriptionProviderId(providerId) ? providerId : null;
  if (xaiProviderId || (
    implicitSubscription && signal.billingRoute === 'subscription' &&
    (model.startsWith(XAI_MODEL_PREFIX) || isExclusiveXaiModelId(model))
  )) {
    const scopeKey = xaiCapacityAccountKey(xaiProviderId ?? 'xai');
    return {
      accountScopeKey: scopeKey,
      poolKeys: activePoolKeysOrWeekly(scopeKey, store),
    };
  }
  if (isClaudeSubscriptionProviderId(providerId)) {
    if (isProviderApi) return null;
    const binding = readAccountBinding(`task:${signal.sessionId}`, 'anthropic');
    const scopeKey = claudeCapacityAccountKey(binding?.accountId ?? 'default');
    return {
      accountScopeKey: scopeKey,
      poolKeys: activePoolKeysOrWeekly(scopeKey, store),
    };
  }

  // Verified coding-plan providers (GLM, Kimi, OpenCode Go, StepFun): scoped strictly by
  // `(providerId, agent, keyDigest)` so different engines or rotated keys never cross-contaminate.
  if (providerId && providerId !== 'xd' && signal.agentKind !== 'acp') {
    const verified = readVerifiedCodingPlanKeyDigest(providerId, signal.agentKind);
    if (verified) {
      const scopeKey = codingPlanCapacityAccountKey(providerId, verified.agent, verified.keyDigest);
      const active = store.readPoolRecords(scopeKey).filter((record) => record.active !== null);
      if (active.length > 0) {
        return {
          accountScopeKey: scopeKey,
          poolKeys: active.map((record) => ({
            poolKey: record.poolKey,
            ...(record.poolLabel ? { poolLabel: record.poolLabel } : {}),
          })),
        };
      }
    }
  }

  return null;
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
  }
}
