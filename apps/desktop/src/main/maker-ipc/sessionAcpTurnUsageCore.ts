import { acpHostProviderIdFromProviderId, isTerminalAgentErrorEvent, type AgentEvent, type Session } from '@cindy/maker-core';
import { catalogReferenceModelKey, computeReferencePriceTokensMoney, resolveCatalogModelReferencePrice } from '../../shared/modelPriceQuote.js';
import { sumMoneyByCurrency } from '../../shared/regionalMoney.js';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { modelUsageTokenCount } from '../usage/modelUsageDelta.js';
import { mayRecordTurnUsage } from '../usage/turnUsageAdmission.js';
import {
  rebroadcastTodaySpend,
  recordModelTurnUsage,
  recordSchedulerTurnCost,
  recordSessionTurnTokens,
  recordSubscriptionCapacityTurn,
  recordTurnUsageOnMessage,
} from './turnUsagePorts.js';
import type { UsageAttribution } from '../localDb/worker/opHandlers/modelUsageTx.js';
import { takeCompanyTurn } from '../usage/companyTokenFacts.js';
import { OTHER_PLUGIN } from '../product-token-usage/dimensions.js';

const lastRecordedGeneration = new WeakMap<Session, number>();

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function positiveDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}
function readUsageDelta(raw: unknown) {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as { usage?: Record<string, unknown>; usageModel?: unknown; usagePrice?: unknown };
  if (!data.usage) return;
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = data.usage;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens) ||
      (cacheReadTokens !== undefined && !isTokenCount(cacheReadTokens)) ||
      (cacheCreationTokens !== undefined && !isTokenCount(cacheCreationTokens))) return;
  const cacheUsageUnavailable = data.usage.cacheUsageUnavailable === true ||
    cacheReadTokens === undefined || cacheCreationTokens === undefined;
  const model = typeof data.usageModel === 'string' ? data.usageModel.trim() : '';
  return {
    model: model || 'unknown',
    explicitPrice: data.usagePrice,
    inputTokensDelta: inputTokens,
    outputTokensDelta: outputTokens,
    ...(cacheUsageUnavailable ? { cacheUsageUnavailable: true as const } : {}),
    cacheReadTokensDelta: cacheReadTokens ?? 0,
    cacheCreateTokensDelta: cacheCreationTokens ?? 0,
  };
}

export function recordSessionAcpTurnUsage(
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId?: string,
  tokenAttribution?: (model: string) => UsageAttribution,
  pluginEngine?: { providerId: string; engineName?: string },
): void {
  if (session.agentKind !== 'acp' || session.remoteHostId || event.runtimeRecovery) return;
  if (acpHostProviderIdFromProviderId(pluginEngine?.providerId ?? getSessionProvider(session.id))?.startsWith('byok-')) return;
  const data = event.data as {
    type?: string;
    usageParts?: unknown;
    durationMs?: unknown;
    turnDurationMs?: unknown;
    generationTrace?: unknown;
  } | undefined;
  const isCompactReceipt = event.type === 'account_usage' && data?.type === 'acp/compact_usage';
  const isPromptEnd =
    (event.type === 'done' || isTerminalAgentErrorEvent(event)) &&
    event.turnScope !== 'background' &&
    data?.type === 'acp/prompt_end';
  if (!isCompactReceipt && !isPromptEnd) return;
  const recordedAt = Date.now();
  const at = new Date(recordedAt);
  const total = readUsageDelta(data);
  if (!total) return;
  let usageDeltas = [total];
  if (Array.isArray(data.usageParts) && data.usageParts.length > 0) {
    const parsed = data.usageParts.map(readUsageDelta);
    if (
      parsed.every((part): part is NonNullable<typeof part> => Boolean(part)) &&
      parsed.some(part => part.cacheUsageUnavailable) === Boolean(total.cacheUsageUnavailable) &&
      (['inputTokensDelta', 'outputTokensDelta', 'cacheReadTokensDelta', 'cacheCreateTokensDelta'] as const).every(
        key => parsed.reduce((sum, part) => sum + part[key], 0) === total[key],
      )
    ) {
      usageDeltas = parsed;
    } else if (total.explicitPrice === undefined) {
      usageDeltas = [{ ...total, model: 'unknown' }];
    }
  }
  const registry = usageDeltas.some(delta => delta.model !== 'unknown' && delta.explicitPrice === undefined)
    ? getActiveCatalog().modelRegistry
    : undefined;
  const modelKeys = usageDeltas.map(delta => catalogReferenceModelKey(delta.model, registry));
  const inputByModel = new Map<string, number>();
  for (const [index, delta] of usageDeltas.entries()) {
    const key = modelKeys[index]!;
    const promptTokens = delta.inputTokensDelta + delta.cacheReadTokensDelta + delta.cacheCreateTokensDelta;
    inputByModel.set(key, (inputByModel.get(key) ?? 0) + promptTokens);
  }
  const deltas = usageDeltas.map(({ explicitPrice, ...delta }, index) => {
    const price = explicitPrice === undefined ? resolveCatalogModelReferencePrice(delta.model, registry, {
      at,
      aggregateInputTokens: (inputByModel.get(modelKeys[index]!) ?? 0) + (delta.model === 'unknown' ? 0 : inputByModel.get('unknown') ?? 0),
    }) : explicitPrice;
    return {
      ...delta,
      money: delta.model === 'unknown' ? undefined : computeReferencePriceTokensMoney(price, [
        delta.inputTokensDelta, delta.outputTokensDelta, delta.cacheReadTokensDelta, delta.cacheCreateTokensDelta,
      ]),
    };
  });

  const generation = event.sessionTurnGeneration ?? session.getTurnGeneration();
  if (isPromptEnd) {
    if (generation <= (lastRecordedGeneration.get(session) ?? -1)) return;
    lastRecordedGeneration.set(session, generation);
  }

  const scope = captureDataOwnerBroadcastScope();
  if (!mayRecordTurnUsage()) return;
  const tokenDelta = deltas.reduce((sum, delta) => sum + modelUsageTokenCount(delta), 0);
  if (tokenDelta > 0) void recordSessionTurnTokens(session.id, tokenDelta);
  const recordCompanyUsage = isPromptEnd && !session.agentDeviceId ? takeCompanyTurn(session, generation) : undefined;
  recordCompanyUsage?.(deltas.filter(delta => delta.model !== 'unknown').map(delta => ({
    model: delta.model,
    input: delta.inputTokensDelta,
    output: delta.outputTokensDelta,
    cacheRead: delta.cacheReadTokensDelta,
    cacheWrite: delta.cacheCreateTokensDelta,
  })));
  void Promise.all(deltas.map(delta => recordModelTurnUsage({
    ...delta, ...pluginEngine, agentKind: 'acp', sessionId: session.id,
    attribution: session.agentDeviceId ? undefined
      : tokenAttribution?.(delta.model) ?? { provider: OTHER_PLUGIN, billingSource: 'unknown' },
  }))).then(() => {
    if (mayRecordTurnUsage()) return rebroadcastTodaySpend(scope);
  });
  if (!session.agentDeviceId) {
    const providerId = getSessionProvider(session.id) ?? null;
    for (const delta of deltas) {
      recordSubscriptionCapacityTurn({
        sessionId: session.id,
        agentKind: 'acp',
        providerId,
        model: delta.model,
        billingRoute: 'subscription',
        money: delta.money,
        tokens: {
          inputTokens: delta.inputTokensDelta,
          outputTokens: delta.outputTokensDelta,
          cacheReadTokens: delta.cacheReadTokensDelta,
          cacheCreateTokens: delta.cacheCreateTokensDelta,
        },
        atMs: recordedAt,
      });
    }
  }

  if (!isPromptEnd || !turnAssistantPersistId) return;
  const perModelTokens = deltas.map(delta => ({
    model: delta.model,
    inputTokens: delta.inputTokensDelta,
    outputTokens: delta.outputTokensDelta,
    cacheReadTokens: delta.cacheReadTokensDelta,
    cacheCreateTokens: delta.cacheCreateTokensDelta,
  }));
  const models = [...new Set(perModelTokens.map(part => part.model))];
  const hasUnpricedUsage = deltas.some(delta => !delta.money && (
    delta.inputTokensDelta + delta.outputTokensDelta + delta.cacheReadTokensDelta + delta.cacheCreateTokensDelta > 0
  ));
  const acpProviderId = pluginEngine?.providerId ?? getSessionProvider(session.id) ?? undefined;
  const acpProviderName = pluginEngine?.engineName?.trim() || undefined;
  const acpBilling = {
    ...(acpProviderId ? { providerId: acpProviderId } : {}),
    ...(acpProviderName ? { providerName: acpProviderName } : {}),
    billingSource: 'subscription' as const,
  };
  const perModelCost = deltas
    .filter(delta => delta.money && delta.money.amount >= 1e-10)
    .map(delta => ({ model: delta.model, money: delta.money!, ...acpBilling }));
  const turnUsageDetails = buildTurnUsageDetails({
    ...acpBilling,
    hasUnpricedUsage,
    inputTokens: total.inputTokensDelta,
    outputTokens: total.outputTokensDelta,
    cacheUsageUnavailable: total.cacheUsageUnavailable,
    cacheReadTokens: total.cacheReadTokensDelta,
    cacheCreateTokens: total.cacheCreateTokensDelta,
    model: models.length === 1 ? models[0] : undefined,
    models: models.length > 0 ? models : undefined,
    perModelTokens,
    ...(perModelCost.length > 0 && !hasUnpricedUsage ? { perModelCost } : {}),
    durationMs: positiveDuration(data.durationMs),
    turnDurationMs: positiveDuration(data.turnDurationMs),
    trace: data.generationTrace,
  });
  if (!turnUsageDetails) return;
  const message = {
    sessionId: session.id,
    clientId: turnAssistantPersistId,
    turnUsageDetails,
    ...(event.turnOrigin?.kind === 'scheduler' ? { turnOrigin: event.turnOrigin } : {}),
  };
  const estimatedAmounts = sumMoneyByCurrency(perModelCost.map(part => part.money))
    .filter(money => money.amount >= 1e-10);
  const [money] = estimatedAmounts;
  if (money && !hasUnpricedUsage) {
    void recordSchedulerTurnCost({
      ...message,
      money,
      estimatedAmounts,
      requireMessage: true,
    });
  } else {
    void recordTurnUsageOnMessage(message);
  }
}
