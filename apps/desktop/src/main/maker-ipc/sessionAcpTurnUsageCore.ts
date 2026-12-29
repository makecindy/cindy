import { acpHostProviderIdFromProviderId, type AgentEvent, type Session } from '@cindy/maker-core';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { catalogReferenceModelKey, computeReferencePriceTokensMoney, getModelPriceQuote, resolveCatalogModelReferencePrice } from '../../shared/modelPriceQuote.js';
import { sumMoneyByCurrency } from '../../shared/regionalMoney.js';
import { pluginEngineHostProviderIdFromProviderId } from '../../shared/pluginEngines.js';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getSessionHostModel, getSessionProvider } from '../maker-host/session-provider-store.js';
import { modelUsageTokenCount } from '../usage/modelUsageDelta.js';
import { normalizeModelIdForPricing, resolveTurnCost } from '../usage/turnCostCalculator.js';
import { mayRecordTurnUsage } from '../usage/turnUsageAdmission.js';
import {
  getGatewayModelPricingForModel,
  rebroadcastTodaySpend,
  recordModelTurnUsage,
  recordSchedulerTurnCost,
  recordSessionTurnSpend,
  recordSessionTurnTokens,
  recordSubscriptionCapacityTurn,
  recordTurnSpend,
  recordTurnUsageOnMessage,
} from './turnUsagePorts.js';
import type { UsageAttribution } from '../localDb/worker/opHandlers/modelUsageTx.js';
import { takeCompanyTurn } from '../usage/companyTokenFacts.js';
import { acpCompanyTokens, parseAcpTurnUsage } from '../usage/acpPromptUsage.js';
import { OTHER_PLUGIN } from '../product-token-usage/dimensions.js';

const lastRecordedGeneration = new WeakMap<Session, number>();

function positiveDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function recordSessionAcpTurnUsage(
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId?: string,
  tokenAttribution?: (model: string) => UsageAttribution,
  pluginEngine?: { providerId: string; engineName?: string },
): void {
  if (session.agentKind !== 'acp' || session.remoteHostId || event.runtimeRecovery) return;
  const sessionProviderId = pluginEngine?.providerId ?? getSessionProvider(session.id) ?? null;
  if (acpHostProviderIdFromProviderId(sessionProviderId)?.startsWith('byok-')) return;
  const data = event.data as {
    durationMs?: unknown;
    turnDurationMs?: unknown;
    generationTrace?: unknown;
  } | undefined;
  const parsed = parseAcpTurnUsage(event);
  if (!parsed) return;
  const { isPromptEnd, total, usageDeltas } = parsed;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(sessionProviderId);
  const cindyGateway = hostProviderId === 'xd';
  const hostModel = cindyGateway ? getSessionHostModel(session.id)?.trim() || undefined : undefined;
  const pricedUsageDeltas = hostModel
    ? usageDeltas.map(delta => ({ ...delta, model: hostModel }))
    : usageDeltas;
  const recordedAt = Date.now();
  const at = new Date(recordedAt);

  const generation = event.sessionTurnGeneration ?? session.getTurnGeneration();
  if (isPromptEnd) {
    if (generation <= (lastRecordedGeneration.get(session) ?? -1)) return;
    lastRecordedGeneration.set(session, generation);
  }

  const needsGatewayPricing = cindyGateway && pricedUsageDeltas.some(delta => delta.model !== 'unknown');
  const scope = captureDataOwnerBroadcastScope();
  if (!mayRecordTurnUsage()) return;
  const acpProviderId = sessionProviderId ?? undefined;
  const acpProviderName = pluginEngine?.engineName?.trim() || undefined;

  const finish = (gatewayPricing: Awaited<ReturnType<typeof getGatewayModelPricingForModel>> | null) => {
    const registry = pricedUsageDeltas.some(delta =>
      delta.model !== 'unknown' && delta.explicitPrice === undefined && !cindyGateway)
      ? getActiveCatalog().modelRegistry
      : undefined;
    const modelKeys = pricedUsageDeltas.map(delta => catalogReferenceModelKey(delta.model, registry));
    const inputByModel = new Map<string, number>();
    for (const [index, delta] of pricedUsageDeltas.entries()) {
      const key = modelKeys[index]!;
      const promptTokens = delta.inputTokensDelta + delta.cacheReadTokensDelta + delta.cacheCreateTokensDelta;
      inputByModel.set(key, (inputByModel.get(key) ?? 0) + promptTokens);
    }
    const deltas = pricedUsageDeltas.map(({ explicitPrice, ...delta }, index) => {
      let money;
      if (delta.model === 'unknown') {
        money = undefined;
      } else if (cindyGateway) {
        const gatewayQuote = getModelPriceQuote(
          gatewayPricing,
          'xd',
          normalizeModelIdForPricing(delta.model),
        );
        money = gatewayQuote?.priority
          ? null
          : resolveTurnCost({
              rawModel: delta.model,
              agent: 'claude-code',
              tokens: {
                inputTokens: delta.inputTokensDelta,
                outputTokens: delta.outputTokensDelta,
                cacheReadTokens: delta.cacheReadTokensDelta,
                cacheCreateTokens: delta.cacheCreateTokensDelta,
                requestBoundaryUnknown: true,
              },
              pricing: gatewayPricing,
              context: {
                providerId: 'xd',
                billingRoute: 'xd-gateway',
                region: CURRENT_CINDY_REGION,
                accessKind: 'managed',
              },
            }).money;
      } else if (explicitPrice !== undefined) {
        money = computeReferencePriceTokensMoney(explicitPrice, [
          delta.inputTokensDelta, delta.outputTokensDelta, delta.cacheReadTokensDelta, delta.cacheCreateTokensDelta,
        ]);
      } else {
        const price = resolveCatalogModelReferencePrice(delta.model, registry, {
          at,
          aggregateInputTokens: (inputByModel.get(modelKeys[index]!) ?? 0) + (delta.model === 'unknown' ? 0 : inputByModel.get('unknown') ?? 0),
        });
        money = computeReferencePriceTokensMoney(price, [
          delta.inputTokensDelta, delta.outputTokensDelta, delta.cacheReadTokensDelta, delta.cacheCreateTokensDelta,
        ]);
      }
      return { ...delta, money };
    });

    const actualAmounts = sumMoneyByCurrency(
      deltas.flatMap(delta => delta.money?.kind === 'actual-cost' ? [delta.money] : []),
    ).filter(money => money.amount >= 1e-10);
    const tokenDelta = deltas.reduce((sum, delta) => sum + modelUsageTokenCount(delta), 0);
    if (tokenDelta > 0) void recordSessionTurnTokens(session.id, tokenDelta);
    for (const amount of actualAmounts) {
      void recordTurnSpend(amount, recordedAt);
      void recordSessionTurnSpend(session.id, amount);
    }
    const recordCompanyUsage = isPromptEnd && !session.agentDeviceId ? takeCompanyTurn(session, generation) : undefined;
    recordCompanyUsage?.(acpCompanyTokens(pricedUsageDeltas));
    const fallbackAttribution = cindyGateway
      ? {
          harness: OTHER_PLUGIN,
          provider: 'xd',
          billingSource: 'cindy-ai',
        }
      : { provider: OTHER_PLUGIN, billingSource: 'unknown' };
    const usagePluginEngine = pluginEngine ?? (sessionProviderId ? { providerId: sessionProviderId } : undefined);
    void Promise.all(deltas.map(delta => recordModelTurnUsage({
      ...delta, ...usagePluginEngine, agentKind: 'acp', sessionId: session.id, recordedAt,
      attribution: session.agentDeviceId ? undefined
        : tokenAttribution?.(delta.model) ?? fallbackAttribution,
    }))).then(() => {
      if (mayRecordTurnUsage()) return rebroadcastTodaySpend(scope);
    });
    if (!session.agentDeviceId) {
      for (const delta of deltas) {
        recordSubscriptionCapacityTurn({
          sessionId: session.id,
          agentKind: 'acp',
          providerId: sessionProviderId,
          model: delta.model,
          billingRoute: cindyGateway ? 'cindy' : 'subscription',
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
    const acpBilling = {
      ...(acpProviderId ? { providerId: acpProviderId } : {}),
      ...(acpProviderName ? { providerName: acpProviderName } : {}),
      billingSource: cindyGateway ? 'cindy-ai' as const : 'subscription' as const,
    };
    const perModelCost = deltas
      .filter(delta => delta.money && delta.money.amount >= 1e-10)
      .map(delta => ({ model: delta.model, money: delta.money!, ...acpBilling }));
    const turnUsageDetails = buildTurnUsageDetails({
      ...acpBilling,
      hasUnpricedUsage,
      inputTokens: total.inputTokensDelta,
      outputTokens: total.outputTokensDelta,
      cacheReadTokens: total.cacheReadTokensDelta,
      cacheCreateTokens: total.cacheCreateTokensDelta,
      model: models.length === 1 ? models[0] : undefined,
      models: models.length > 0 ? models : undefined,
      perModelTokens,
      ...(perModelCost.length > 0 && !hasUnpricedUsage ? { perModelCost } : {}),
      durationMs: positiveDuration(data?.durationMs),
      turnDurationMs: positiveDuration(data?.turnDurationMs),
      trace: data?.generationTrace,
    });
    if (!turnUsageDetails) return;
    const message = {
      sessionId: session.id,
      clientId: turnAssistantPersistId,
      turnUsageDetails,
      ...(event.turnOrigin?.kind === 'scheduler' ? { turnOrigin: event.turnOrigin } : {}),
    };
    const scheduledActualAmounts = sumMoneyByCurrency(
      perModelCost.flatMap(part => part.money.kind === 'actual-cost' ? [part.money] : []),
    ).filter(money => money.amount >= 1e-10);
    const scheduledEstimatedAmounts = sumMoneyByCurrency(
      perModelCost.flatMap(part => part.money.kind === 'value-estimate' ? [part.money] : []),
    ).filter(money => money.amount >= 1e-10);
    const [money] = scheduledActualAmounts.length > 0 ? scheduledActualAmounts : scheduledEstimatedAmounts;
    if (money && !hasUnpricedUsage) {
      void recordSchedulerTurnCost({
        ...message,
        money,
        ...(scheduledActualAmounts.length > 0 ? { actualAmounts: scheduledActualAmounts } : {}),
        ...(scheduledEstimatedAmounts.length > 0 ? { estimatedAmounts: scheduledEstimatedAmounts } : {}),
        requireMessage: true,
      });
    } else {
      void recordTurnUsageOnMessage(message);
    }
  };

  if (needsGatewayPricing) {
    void getGatewayModelPricingForModel().catch(() => null).then(pricing => finish(pricing ?? null));
  } else {
    finish(null);
  }
}
