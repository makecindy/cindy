import { claudeCompanyTokens, takeCompanyTurn } from '../usage/companyTokenFacts.js';
import { captureSessionTurnUsageContext, decideSessionTurnUsageContext, sshTokenAttribution, tokenAttribution, turnBillingSource, type TurnUsageContext } from './turnUsageContextCore.js';
import { isOpenAiSubscriptionProviderId } from './turnUsagePorts.js';
import type { AgentEvent, Session } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import { readClaudeApiKey } from './turnUsagePorts.js';
import { recordSessionTurnSpend, recordSessionTurnTokens } from './turnUsagePorts.js';
import { recordSchedulerTurnCost, recordTurnUsageOnMessage } from './turnUsagePorts.js';
import { recordModelMismatchOnMessage } from './turnUsagePorts.js';
import {
  detectClaudeModelMismatch,
  resolveModelMismatchProviderName,
} from '../../shared/modelMismatch.js';
import { triggerClaudeAccountUsageRefresh } from './turnUsagePorts.js';
import {
  getGatewayModelPricingForModel,
} from './turnUsagePorts.js';
import { getReferenceModelPricing, getCodexProviderSubscriptionValuePrice } from '../usage/referenceModelPricingCore.js';
import {
  ClaudeOutputLagTimingGuard,
  computeModelUsageDeltas,
  modelUsageTokenCount,
  type ModelUsageCumulative,
  type ModelUsageDeltaEntry,
} from '../usage/modelUsageDelta.js';
import {
  claudeSubscriptionUsageModelKey,
  getSubscriptionValuePriceFor,
} from '../usage/usageModelKeys.js';
import {
  billingRouteForExplicitProvider,
  claudeModelBilling,
  buildClaudeTurnUsageDetails,
  computePriceQuoteTurnMoney,
  normalizeTurnUsageSegments,
  normalizeModelIdForPricing,
  hasNonStandardObservedSegment,
  resolveClaudeSubscriptionQuote,
  resolveClaudeTurnCostSinks,
  sumTurnUsageSegments,
  type BillingRoute,
} from '../usage/turnCostCalculator.js';
import {
  CHATGPT_MODEL_PREFIX,
  isExclusiveXaiModelId,
  isSubscriptionDirectRoute,
} from '../../shared/subscriptionModels.js';
import {
  sumMoneyByCurrency,
  usdMoney,
  type MoneyCurrency,
  type RegionalMoney,
} from '../../shared/regionalMoney.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import {
  recordProviderAccountActivity,
  recordSubscriptionCapacityTurn,
  triggerClaudeSubscriptionUsageRefresh,
  triggerCodexAccountUsageRefresh,
  triggerXaiSubscriptionUsageRefresh,
} from './turnUsagePorts.js';
import {
  rebroadcastTodaySpend,
  recordModelTurnUsage,
  recordTurnSpend,
} from './turnUsagePorts.js';
import { broadcastSchedulerChanged } from './turnUsagePorts.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { readClaudeSessionRoute } from '../maker-host/claude-session-route-registry.js';

export interface RecordSessionClaudeTurnUsageDeps {
  readonly turnUsageContextBySession: Map<string, TurnUsageContext>;
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly readSessionModelForUsage: (sessionId: string) => Promise<string>;
  readonly lastReportedModelUsageBySession: Map<string, Map<string, ModelUsageCumulative>>;
  readonly claudeOutputLagTimingGuard: Pick<ClaudeOutputLagTimingGuard, 'evaluate'>;
  readonly lastReportedCostUsdBySession: Map<string, number>;
  readonly log: Pick<ReturnType<typeof createLogger>, 'warn'>;
  readonly unpricedSubscriptionValueMarker: (currency?: MoneyCurrency) => RegionalMoney;
}

function wholeTurnStaysBelowFirstBand(
  deltas: { inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number },
  quote: { inputTokenPriceBands?: readonly { minInputTokens: number }[] } | undefined,
): boolean {
  const bands = quote?.inputTokenPriceBands;
  if (!bands?.length) return true;
  const upperTiers = bands.map(band => band.minInputTokens).filter(min => min > 0);
  if (upperTiers.length === 0) return true;
  const lowestTier = Math.min(...upperTiers);
  return deltas.inputTokens + deltas.cacheReadTokens + deltas.cacheCreateTokens < lowestTier;
}

export function recordSessionClaudeTurnUsage(
  deps: RecordSessionClaudeTurnUsageDeps,
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId: string | undefined,
  completedTurnWallClockMs: number | undefined,
  isContinuationBoundary: boolean,
) {
  if (event.type === 'done' && event.source === 'claude-code') {
    let capacityBooking: Promise<void> | undefined;
    let turnContext = deps.turnUsageContextBySession.get(session.id) ?? captureSessionTurnUsageContext(session, 'claude-code');
    const decision = decideSessionTurnUsageContext(session, 'claude-code', turnContext);
    const decided = decision instanceof Promise ? decision.then(context => { turnContext = context; }) : undefined;
    deps.turnUsageContextBySession.delete(session.id);
    const modelPromise =
      deps.turnModelPromiseBySession.get(session.id) ?? deps.readSessionModelForUsage(session.id);
    deps.turnModelPromiseBySession.delete(session.id);
    const doneData = event.data as
      | {
          total_cost_usd?: unknown;
          duration_ms?: unknown;
          duration_api_ms?: unknown;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          modelUsage?: Record<string, unknown>;
          usageSegments?: unknown;
          usageSegmentsComplete?: unknown;
          generationTrace?: unknown;
          modelUsageCumulativeStartsAtZero?: unknown;
          assistant_message_id?: unknown;
          is_error?: unknown;
        }
      | undefined;
    const cumulative = doneData?.total_cost_usd;
    const modelUsage = doneData?.modelUsage;
    const claudeUsageSegments = normalizeTurnUsageSegments(doneData?.usageSegments);
    const claudeUsageSegmentsComplete =
      doneData?.usageSegmentsComplete === true && (claudeUsageSegments?.length ?? 0) > 0;
    const claudeTurnDurationMs =
      completedTurnWallClockMs ??
      (typeof doneData?.duration_ms === 'number' ? doneData.duration_ms : undefined);
    let modelUsageDeltas: ModelUsageDeltaEntry[] | undefined;
    if (modelUsage && typeof modelUsage === 'object') {
      const observedByModel = claudeUsageSegmentsComplete
        ? (() => {
            const grouped = new Map<string, ReturnType<typeof sumTurnUsageSegments>>();
            for (const segment of claudeUsageSegments ?? []) {
              const model = normalizeModelIdForPricing(segment.model);
              const previous = grouped.get(model) ?? {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheCreateTokens: 0,
              };
              grouped.set(model, {
                inputTokens: previous.inputTokens + segment.inputTokens,
                outputTokens: previous.outputTokens + segment.outputTokens,
                cacheReadTokens: previous.cacheReadTokens + segment.cacheReadTokens,
                cacheCreateTokens: previous.cacheCreateTokens + segment.cacheCreateTokens,
              });
            }
            return grouped;
          })()
        : undefined;
      const { next, deltas } = computeModelUsageDeltas(
        deps.lastReportedModelUsageBySession.get(session.id),
        modelUsage,
        observedByModel,
        {
          cumulativeStartsAtZero: doneData?.modelUsageCumulativeStartsAtZero === true,
        },
      );
      deps.lastReportedModelUsageBySession.set(session.id, next);
      modelUsageDeltas = deltas;
    }
    const outputLagTiming = deps.claudeOutputLagTimingGuard.evaluate(
      session.id,
      modelUsageDeltas ?? [],
      !isContinuationBoundary,
      typeof doneData?.assistant_message_id === 'string'
        ? doneData.assistant_message_id
        : undefined,
      doneData?.is_error !== true,
    );
    const claudeGenerationDurationMs = outputLagTiming.suppressTiming
      ? undefined
      : typeof doneData?.duration_api_ms === 'number'
        ? doneData.duration_api_ms
        : undefined;
    const prevReportedCost = deps.lastReportedCostUsdBySession.get(session.id);
    if (typeof cumulative === 'number' && cumulative >= 0) {
      deps.lastReportedCostUsdBySession.set(session.id, cumulative);
    }
    if (modelUsageDeltas && outputLagTiming.detected) {
      deps.log.warn(
        `turn output likely lagging upstream settlement (session=${session.id}): ` +
          modelUsageDeltas
            .map(
              (d) =>
                `${d.model} out=${d.outputTokensDelta} in=${d.inputTokensDelta} ` +
                `cacheRead=${d.cacheReadTokensDelta} cacheCreate=${d.cacheCreateTokensDelta}`,
            )
            .join('; '),
      );
    }
    let cachedClaudeRouteMeta:
      | {
          sessionProviderForBilling: string | null;
          observedClaudeRoute: ReturnType<typeof readClaudeSessionRoute>;
          explicitProviderBillingRoute: ReturnType<typeof billingRouteForExplicitProvider>;
          isClaudeSubscriptionSession: boolean;
          billingRoute: BillingRoute;
        }
      | undefined;
    const resolveClaudeRouteMeta = () => {
      if (cachedClaudeRouteMeta) return cachedClaudeRouteMeta;
      const sessionProviderForBilling = turnContext.providerId ?? null;
      const observedClaudeRoute =
        sessionProviderForBilling == null ? readClaudeSessionRoute(session.id) : null;
      const explicitProviderBillingRoute = billingRouteForExplicitProvider(
        sessionProviderForBilling,
        turnContext.accessKind,
      );
      const isClaudeSubscriptionSession =
        !session.remoteHostId &&
        (turnContext.subscriptionKind === 'claude' ||
          (sessionProviderForBilling == null &&
            (observedClaudeRoute != null
              ? observedClaudeRoute === 'subscription'
              : !readClaudeApiKey())));
      const billingRoute: BillingRoute = session.remoteHostId || turnContext.deviceRouteUnknown
        ? 'unknown'
        : isClaudeSubscriptionSession
          ? 'subscription'
          : (explicitProviderBillingRoute ??
            (observedClaudeRoute === 'gateway' ? 'xd-gateway' : 'unknown'));
      cachedClaudeRouteMeta = {
        sessionProviderForBilling,
        observedClaudeRoute,
        explicitProviderBillingRoute,
        isClaudeSubscriptionSession,
        billingRoute,
      };
      return cachedClaudeRouteMeta;
    };
    if (turnAssistantPersistId && modelUsageDeltas && modelUsageDeltas.length > 0) {
      const mismatchClientId = turnAssistantPersistId;
      const actualEntries = modelUsageDeltas.map((d) => ({
        model: d.model,
        outputTokens: d.outputTokensDelta,
      }));
      const effectiveSelectedModel =
        turnContext.selectedModel && turnContext.selectedModel !== 'unknown'
          ? turnContext.selectedModel
          : undefined;
      const readMismatchProviderName = () => {
        const { observedClaudeRoute, billingRoute } = resolveClaudeRouteMeta();
        return resolveModelMismatchProviderName({
          providerId: turnContext.providerId,
          providerName: turnContext.providerName,
          subscriptionKind: turnContext.subscriptionKind,
          observedClaudeRoute,
          officialAnthropicApi: turnContext.officialAnthropicApi,
          billingRoute,
        });
      };
      const mismatchProviderName = decided ? decided.then(readMismatchProviderName) : readMismatchProviderName();
      const selectedModelPromise = effectiveSelectedModel
        ? Promise.resolve(effectiveSelectedModel)
        : modelPromise;
      void selectedModelPromise
        .then(async (selectedModel) => {
          const mismatch = detectClaudeModelMismatch(
            selectedModel,
            actualEntries,
            mismatchProviderName instanceof Promise ? await mismatchProviderName : mismatchProviderName,
          );
          if (mismatch) {
            return recordModelMismatchOnMessage({
              sessionId: session.id,
              clientId: mismatchClientId,
              mismatch,
            });
          }
        })
        .catch(() => {
        });
    }
    if (
      (modelUsageDeltas && modelUsageDeltas.length > 0) ||
      (claudeUsageSegments?.length ?? 0) > 0
    ) {
      const recordedAt = Date.now();
      const deltas = modelUsageDeltas ?? [];
      capacityBooking = (async () => {
        if (decided) await decided;
        const {
          sessionProviderForBilling,
          observedClaudeRoute,
          explicitProviderBillingRoute,
          billingRoute,
        } = resolveClaudeRouteMeta();
        const pricing =
          billingRoute === 'xd-gateway'
            ? await getGatewayModelPricingForModel().catch(() => null)
            : getReferenceModelPricing();
        const resolvedTurnModel = normalizeModelIdForPricing(
          await modelPromise.catch(() => 'unknown'),
        );
        const selectedModel =
          resolvedTurnModel !== 'unknown'
            ? resolvedTurnModel
            : normalizeModelIdForPricing(turnContext.selectedModel);
        const claudeOpaqueModelIds = turnContext.opaqueModelIdsByAgent?.['claude-code'];
        const isSelectedOpaque = Boolean(
          claudeOpaqueModelIds?.length &&
            (selectedModel === 'unknown' || claudeOpaqueModelIds.includes(selectedModel)),
        );
        const { turnMoney, actualByCurrency, estimatedTurnMoney, perModel } = resolveClaudeTurnCostSinks(
          deltas,
          pricing,
          {
            providerId: sessionProviderForBilling,
            billingRoute,
            region: CURRENT_CINDY_REGION,
            accessKind: turnContext.accessKind,
            ...(selectedModel !== 'unknown' ? { selectedModel } : {}),
            ...(isSelectedOpaque ? { opaqueModelId: true } : {}),
            opaqueModelIds: claudeOpaqueModelIds,
            ...(turnContext.officialAnthropicApi !== undefined
              ? { officialAnthropicApi: turnContext.officialAnthropicApi }
              : {}),
            ...(turnContext.officialAnthropicModels !== undefined
              ? { officialAnthropicModels: turnContext.officialAnthropicModels }
              : {}),
          },
          claudeUsageSegments,
          claudeUsageSegmentsComplete,
        );
        const billing = turnBillingSource(turnContext, billingRoute);
        const resolvedUsageDeltas: ModelUsageDeltaEntry[] = perModel.map((item) => ({
          model: item.model,
          costUsdDelta: item.money?.kind === 'actual-cost' ? item.money.amount : 0,
          inputTokensDelta: item.deltas.inputTokens,
          outputTokensDelta: item.deltas.outputTokens,
          cacheReadTokensDelta: item.deltas.cacheReadTokens,
          cacheCreateTokensDelta: item.deltas.cacheCreateTokens,
        }));
        const tokenDelta = resolvedUsageDeltas.reduce((sum, delta) => sum + modelUsageTokenCount(delta), 0);
        if (tokenDelta > 0) void recordSessionTurnTokens(session.id, tokenDelta);
        const modelUsageWrites: Promise<unknown>[] = [];
        let hasSubscriptionValueRow = false;
        let hasUnpricedNonStandardUsage = false;
        const companyUsage = !session.remoteHostId && !session.agentDeviceId && sessionProviderForBilling !== 'xd' &&
          (turnContext.subscriptionKind === 'claude' || observedClaudeRoute === 'subscription' ||
            (explicitProviderBillingRoute === 'provider-api' && turnContext.isUserProviderRoute) ||
            explicitProviderBillingRoute === 'subscription') ? takeCompanyTurn(turnContext) : undefined;
        if (companyUsage && (billingRoute === 'subscription' || billingRoute === 'provider-api')) {
          companyUsage(claudeCompanyTokens(perModel));
        }
        for (const m of perModel) {
          const isSubscriptionValueRow = m.source === 'subscription';
          const pricingModel = m.pricingModel ?? m.model;
          const subscriptionQuote = isSubscriptionValueRow
            ? resolveClaudeSubscriptionQuote(m, model =>
                (sessionProviderForBilling
                  ? getCodexProviderSubscriptionValuePrice(sessionProviderForBilling, model, pricing, undefined, undefined, 'claude-code')
                  : undefined) ?? getSubscriptionValuePriceFor('claude-code', model, pricing),
              )
            : undefined;
          const hasNonStandardObservedSegmentForTurn = hasNonStandardObservedSegment(
            claudeUsageSegments,
            [m.model, m.pricingModel],
          );
          const subscriptionEstimate =
            isSubscriptionValueRow
              ? m.segments && m.segments.length > 0
                ? computePriceQuoteTurnMoney(m.deltas, subscriptionQuote, m.segments)
                : (m.segments === undefined || claudeUsageSegmentsComplete) && !hasNonStandardObservedSegmentForTurn
                  ? computePriceQuoteTurnMoney(
                      wholeTurnStaysBelowFirstBand(m.deltas, subscriptionQuote)
                        ? m.deltas
                        : { ...m.deltas, requestBoundaryUnknown: true },
                      subscriptionQuote,
                    )
                  : null
              : null;
          if (subscriptionEstimate?.amount) {
            m.money = subscriptionEstimate;
          }
          if (
            !m.money &&
            hasNonStandardObservedSegmentForTurn &&
            m.deltas.inputTokens + m.deltas.outputTokens + m.deltas.cacheReadTokens + m.deltas.cacheCreateTokens > 0
          ) {
            hasUnpricedNonStandardUsage = true;
          }
          if (isSubscriptionValueRow)
            hasSubscriptionValueRow = true;
          const modelRowMoney =
            m.money?.kind === 'actual-cost'
              ? m.money
              : isSubscriptionValueRow
                ? (subscriptionEstimate ?? deps.unpricedSubscriptionValueMarker(subscriptionQuote?.currency))
                : null;
          modelUsageWrites.push(
            recordModelTurnUsage({
              sessionId: session.id,
              agentKind: 'claude-code',
              recordedAt,
              attribution: session.agentDeviceId ? undefined
                : session.remoteHostId ? sshTokenAttribution
                : tokenAttribution(claudeModelBilling(m, billing), turnContext),
              model:
                isSubscriptionValueRow
                  ? claudeSubscriptionUsageModelKey(m.model)
                  : m.model,
              money: modelRowMoney,
              inputTokensDelta: m.deltas.inputTokens,
              outputTokensDelta: m.deltas.outputTokens,
              cacheReadTokensDelta: m.deltas.cacheReadTokens,
              cacheCreateTokensDelta: m.deltas.cacheCreateTokens,
            }),
          );
          if (
            !session.remoteHostId &&
            !session.agentDeviceId &&
            m.source !== 'gateway' &&
            (isSubscriptionValueRow || (billingRoute === 'provider-api' && sessionProviderForBilling && sessionProviderForBilling !== 'xd'))
          ) {
            const directBridge = isSubscriptionValueRow && !turnContext.isUserProviderRoute && isSubscriptionDirectRoute(pricingModel);
            recordSubscriptionCapacityTurn({
              sessionId: session.id,
              agentKind: 'claude-code',
              providerId: directBridge ? null : (sessionProviderForBilling ?? 'anthropic'),
              model: pricingModel,
              billingRoute: isSubscriptionValueRow ? 'subscription' : 'provider-api',
              money: m.money,
              tokens: m.deltas,
              atMs: recordedAt,
            });
          }
        }
        if ((hasSubscriptionValueRow || estimatedTurnMoney) && !turnMoney) {
          void Promise.allSettled(modelUsageWrites).then(() => rebroadcastTodaySpend());
        }
        const estimatedAmounts = sumMoneyByCurrency(perModel.flatMap(item =>
          item.money?.kind === 'value-estimate' ? [item.money] : []));
        if (turnMoney && turnMoney.amount > 0) {
          const turnUsageDetails = buildClaudeTurnUsageDetails(
            doneData?.usage,
            resolvedUsageDeltas,
            'unknown',
            perModel,
            claudeGenerationDurationMs,
            claudeTurnDurationMs,
            billing,
            doneData?.generationTrace,
            hasUnpricedNonStandardUsage,
          );
          for (const amount of actualByCurrency) {
            recordTurnSpend(amount);
            recordSessionTurnSpend(session.id, amount);
          }
          const changedScheduleId = await recordSchedulerTurnCost({
            sessionId: session.id,
            clientId: turnAssistantPersistId,
            money: turnMoney,
            actualAmounts: actualByCurrency,
            estimatedAmounts,
            turnUsageDetails,
            turnOrigin: event.turnOrigin,
          });
          if (changedScheduleId) broadcastSchedulerChanged(changedScheduleId);
        } else if (turnAssistantPersistId || event.turnOrigin?.kind === 'scheduler') {
          const turnEstimatedValue = estimatedAmounts[0] ?? estimatedTurnMoney;
          const turnUsageDetails = buildClaudeTurnUsageDetails(
            doneData?.usage,
            resolvedUsageDeltas,
            'unknown',
            perModel,
            claudeGenerationDurationMs,
            claudeTurnDurationMs,
            billing,
            doneData?.generationTrace,
            hasUnpricedNonStandardUsage,
          );
          if (turnEstimatedValue && turnEstimatedValue.amount > 0) {
            const changedScheduleId = await recordSchedulerTurnCost({
              sessionId: session.id,
              clientId: turnAssistantPersistId,
              money: turnEstimatedValue,
              estimatedAmounts,
              turnUsageDetails,
              turnOrigin: event.turnOrigin,
            });
            if (changedScheduleId) broadcastSchedulerChanged(changedScheduleId);
          } else if (turnAssistantPersistId) {
            await recordTurnUsageOnMessage({
              sessionId: session.id,
              clientId: turnAssistantPersistId,
              turnUsageDetails,
            });
          }
        }
      })();
    } else if (typeof cumulative === 'number' && cumulative >= 0) {
      const rawDelta =
        prevReportedCost === undefined ? 0 : Math.max(0, cumulative - prevReportedCost);
      void (async () => {
        if (decided) await decided;
        let resolvedModel = 'unknown';
        try {
          const model = await modelPromise;
          resolvedModel = model;
        } catch {
        }
        const turnUsageDetails = buildClaudeTurnUsageDetails(
          undefined,
          undefined,
          resolvedModel,
          undefined,
          claudeGenerationDurationMs,
          claudeTurnDurationMs,
          undefined,
          doneData?.generationTrace,
        );
        const recordUsageOnly = async () => {
          if (!turnAssistantPersistId) return;
          await recordTurnUsageOnMessage({
            sessionId: session.id,
            clientId: turnAssistantPersistId,
            turnUsageDetails,
          });
        };
        if (rawDelta <= 0) {
          await recordUsageOnly();
          return;
        }
        const providerId = turnContext.providerId;
        const observedRoute = providerId == null ? readClaudeSessionRoute(session.id) : null;
        const explicitProviderRoute = billingRouteForExplicitProvider(
          providerId,
          turnContext.accessKind,
        );
        const route: BillingRoute = session.remoteHostId || turnContext.deviceRouteUnknown
          ? 'unknown'
          : turnContext.subscriptionKind === 'claude' || observedRoute === 'subscription'
            ? 'subscription'
            : (explicitProviderRoute ?? (observedRoute === 'gateway' ? 'xd-gateway' : 'unknown'));
        if (route !== 'provider-api' && isSubscriptionDirectRoute(resolvedModel)) {
          await recordUsageOnly();
          return;
        }
        if (route !== 'provider-api' || turnContext.accessKind === 'managed') {
          await recordUsageOnly();
          return;
        }
        const claudeOpaqueModelIds = turnContext.opaqueModelIdsByAgent?.['claude-code'];
        const normalizedFallbackModel = normalizeModelIdForPricing(resolvedModel);
        if (
          claudeOpaqueModelIds?.length &&
          (normalizedFallbackModel === 'unknown' ||
            claudeOpaqueModelIds.includes(normalizedFallbackModel))
        ) {
          await recordUsageOnly();
          return;
        }
        const money = usdMoney(rawDelta);
        recordTurnSpend(money);
        recordSessionTurnSpend(session.id, money);
        const changedScheduleId = await recordSchedulerTurnCost({
          sessionId: session.id,
          clientId: turnAssistantPersistId,
          money,
          turnUsageDetails,
          turnOrigin: event.turnOrigin,
        });
        if (changedScheduleId) broadcastSchedulerChanged(changedScheduleId);
      })();
    }
    void triggerClaudeAccountUsageRefresh();
    if (!session.remoteHostId && turnContext.providerId && turnContext.providerId !== 'xd') {
      recordProviderAccountActivity(turnContext.providerId);
    }
    void modelPromise
      .then((m) => {
        const providerId = turnContext.providerId;
        if (m && m.startsWith(CHATGPT_MODEL_PREFIX) && (providerId == null || isOpenAiSubscriptionProviderId(providerId))) triggerCodexAccountUsageRefresh(providerId ?? undefined);
        if (m && isExclusiveXaiModelId(m)) triggerXaiSubscriptionUsageRefresh(providerId ?? undefined);
      })
      .catch(() => {
      });
    triggerClaudeSubscriptionUsageRefresh(getSessionProvider(session.id) ?? undefined);
    return capacityBooking;
  }
}
