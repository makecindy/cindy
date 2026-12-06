import { recordCompanyPiRoots } from '../usage/companyPiReceipts.js';
import { takeCompanyTurn } from '../usage/companyTokenFacts.js';
import { piModelBilling, captureTurnUsageContext, sshTokenAttribution, tokenAttribution, turnBillingSource, type TurnUsageContext } from './turnUsageContextCore.js';
import { isOpenAiSubscriptionProviderId } from './turnUsagePorts.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { isTerminalAgentErrorEvent } from '@cindy/maker-core';
import { isPiReceiptPayload, recordPiUsageReceipts, trackPiUsageWrite } from './piUsageReceiptsCore.js';

import { buildTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { recordSessionTurnSpend, recordSessionTurnTokens } from './turnUsagePorts.js';
import {
  piUsageToTokens,
  recordSchedulerTurnCost,
  recordTurnUsageOnMessage,
} from './turnUsagePorts.js';
import { triggerClaudeAccountUsageRefresh } from './turnUsagePorts.js';
import { getGatewayModelPricingForModel } from './turnUsagePorts.js';
import { getReferenceModelPricing, getCodexProviderSubscriptionValuePrice } from '../usage/referenceModelPricingCore.js';
import {
  getSubscriptionValuePriceFor,
  piSubscriptionUsageModelKey,
} from '../usage/usageModelKeys.js';
import {
  computePriceQuoteTurnMoney,
  normalizeTurnUsageSegments,
  normalizeModelIdForPricing,
  resolveTurnCost,
  sumTurnUsageSegments,
  type BillingRoute,
} from '../usage/turnCostCalculator.js';
import {
  CHATGPT_MODEL_PREFIX,
  XAI_MODEL_PREFIX,
  isSubscriptionDirectRoute,
} from '../../shared/subscriptionModels.js';
import { sumMoneyByCurrency, type MoneyCurrency, type RegionalMoney } from '../../shared/regionalMoney.js';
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

const completedReceipts = new WeakMap<Session, Set<string>>();

export interface RecordSessionPiTurnUsageDeps {
  readonly turnUsageContextBySession: Map<string, TurnUsageContext>;
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly readSessionModelForUsage: (sessionId: string) => Promise<string>;
  readonly unpricedSubscriptionValueMarker: (currency?: MoneyCurrency) => RegionalMoney;
}

export function recordSessionPiTurnUsage(
  deps: RecordSessionPiTurnUsageDeps,
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId: string | undefined,
) {
  const raw = (event.data as { usage?: unknown } | undefined)?.usage;
  const identified = event.source === 'pi' && isPiReceiptPayload(raw);
  if (identified) {
    const context = deps.turnUsageContextBySession.get(session.id) ?? captureTurnUsageContext(session.id, undefined, 'pi', session.model);
    recordPiUsageReceipts(session, raw, context);
    if (event.type === 'account_usage') return;
    if (event.type !== 'done' && !isTerminalAgentErrorEvent(event)) return;
    const completed = completedReceipts.get(session) ?? new Set<string>();
    if (completed.has(raw.settlementId)) return;
    completed.add(raw.settlementId);
    if (completed.size > 64) completed.delete(completed.values().next().value!);
    completedReceipts.set(session, completed);
  }
  // Pi done 事件同样携带 per-turn token/cache 明细。Pi 复用 Cindy 的 provider
  // 路由，因此计费形态必须看 session provider，而不是把它当成一个新的计费方：
  //   openai / anthropic / xai → 用户订阅，显示剩余窗口 + 本对话价值；
  //   xd / 默认网关            → 实际 gateway cost。
  // usage 事实无论价格是否可解析都持久化，保证新模型也能看到 cache 命中明细。
  if ((event.type === 'done' || (identified && isTerminalAgentErrorEvent(event))) && event.source === 'pi') {
    const turnContext = deps.turnUsageContextBySession.get(session.id) ?? captureTurnUsageContext(session.id, undefined, 'pi', session.model);
    const sessionProvider = turnContext.providerId;
    // New Pi payloads carry the tariff on every request segment. Keep the
    // turn-start snapshot only as a compatibility fallback for older or
    // incomplete payloads that have no explicit priceVariant.
    const piPriceVariant =
      turnContext.piFastMode
        ? 'priority'
        : 'standard';
    deps.turnUsageContextBySession.delete(session.id);
    const modelPromise =
      deps.turnModelPromiseBySession.get(session.id) ?? deps.readSessionModelForUsage(session.id);
    deps.turnModelPromiseBySession.delete(session.id);
    const rawUsage = (event.data as { usage?: unknown } | undefined)?.usage;
    if (rawUsage && typeof rawUsage === 'object') {
      const recordedAt = Date.now();
      const tokens = piUsageToTokens(
        rawUsage as {
          inputTokens?: number;
          outputTokens?: number;
          cacheReadTokens?: number;
          cacheCreationTokens?: number;
        },
      );
      const piUsageSegments = normalizeTurnUsageSegments(
        identified ? raw.receipts : (rawUsage as { segments?: unknown }).segments,
      ).map((segment) => ({
        ...segment,
        // Parent requests use this session's bridge preference. Delegated
        // child requests have an independent process and are standard
        // unless their own payload explicitly reports another variant.
        priceVariant:
          segment.priceVariant ?? (segment.id?.startsWith('pi:') ? piPriceVariant : 'standard'),
      }));
      const piSegmentTotals = sumTurnUsageSegments(piUsageSegments);
      const piSegmentsReliable = identified || (
        (rawUsage as { segmentsComplete?: unknown }).segmentsComplete === true &&
        piUsageSegments.length > 0 &&
        piSegmentTotals.inputTokens === tokens.inputTokens &&
        piSegmentTotals.outputTokens === tokens.outputTokens &&
        piSegmentTotals.cacheReadTokens === tokens.cacheReadTokens &&
        piSegmentTotals.cacheCreateTokens === tokens.cacheCreateTokens);
      const totalTokens =
        tokens.inputTokens +
        tokens.outputTokens +
        tokens.cacheReadTokens +
        tokens.cacheCreateTokens;
      if (!identified) trackPiUsageWrite(recordSessionTurnTokens(session.id, totalTokens));
      const capacityBooking = (async () => {
        let turnModel = 'unknown';
        try {
          turnModel = await modelPromise;
        } catch {
          // 模型读取失败仍持久化 token/cache，模型显示为 unknown。
        }
        const pricingModel = normalizeModelIdForPricing(turnModel);
        const isCustomProviderRoute = turnContext.isUserProviderRoute;
        const effectiveProvider =
          sessionProvider ??
          (pricingModel.startsWith(CHATGPT_MODEL_PREFIX)
            ? 'openai'
            : pricingModel.startsWith(XAI_MODEL_PREFIX)
              ? 'xai'
              : null);
        const isSubscriptionValue =
          turnContext.subscriptionKind !== null ||
          turnContext.accessKind === 'subscription' ||
          (!isCustomProviderRoute && isSubscriptionDirectRoute(pricingModel));
        const billingRoute: BillingRoute = isCustomProviderRoute && !isSubscriptionValue
          ? 'provider-api'
          : isSubscriptionValue
            ? 'subscription'
            : 'xd-gateway';
        const effectiveSegments = piSegmentsReliable ? piUsageSegments : [];
        const groupedSegments = new Map<
          string,
          { segments: typeof effectiveSegments; tokens: typeof tokens; sdkCostUsd: number }
        >();
        for (const segment of effectiveSegments) {
          const model = normalizeModelIdForPricing(segment.model ?? turnModel);
          const group = groupedSegments.get(model) ?? {
            segments: [],
            tokens: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
            },
            sdkCostUsd: 0,
          };
          group.segments.push(segment);
          group.tokens.inputTokens += segment.inputTokens;
          group.tokens.outputTokens += segment.outputTokens;
          group.tokens.cacheReadTokens += segment.cacheReadTokens;
          group.tokens.cacheCreateTokens += segment.cacheCreateTokens;
          group.sdkCostUsd += segment.costUsd ?? 0;
          groupedSegments.set(model, group);
        }
        if (!session.remoteHostId && !session.agentDeviceId && sessionProvider !== 'xd' && piSegmentsReliable &&
            (turnContext.subscriptionKind !== null || turnContext.accessKind === 'subscription' || isCustomProviderRoute)) {
          const record = takeCompanyTurn(turnContext);
          if (record) recordCompanyPiRoots(record, effectiveSegments);
        }
        // An explicitly incomplete segment payload must not be collapsed
        // into one synthetic request for pricing. Keep the aggregate token
        // fact under the selected model while leaving money unavailable.
        if (groupedSegments.size === 0) {
          groupedSegments.set(pricingModel, { segments: [], tokens, sdkCostUsd: 0 });
        }

        // 一次主 agent 请求 = 一步（子代理 pi-child: 与未归因段不数）。每步上下文取
        // 该次请求实际重发的输入侧，用来判断「合并 N 步」是否划算。
        const mainSegments = effectiveSegments.filter((segment) => segment.id?.startsWith('pi:'));
        const steps = mainSegments.length;
        const stepContextTokens =
          steps > 0
            ? Math.round(
                mainSegments.reduce(
                  (sum, segment) =>
                    sum + segment.inputTokens + segment.cacheReadTokens + segment.cacheCreateTokens,
                  0,
                ) / steps,
              )
            : undefined;
        const durationMs =
          typeof (rawUsage as { durationMs?: unknown }).durationMs === 'number'
            ? (rawUsage as { durationMs: number }).durationMs
            : undefined;
        const turnDurationMs =
          typeof (rawUsage as { turnDurationMs?: unknown }).turnDurationMs === 'number'
            ? (rawUsage as { turnDurationMs: number }).turnDurationMs
            : undefined;
        const billing = turnBillingSource(turnContext, billingRoute);
        if (billing.billingSource === 'subscription' && !billing.providerId && effectiveProvider) billing.providerId = effectiveProvider;
        const attributionFor = (model: string) => session.agentDeviceId ? undefined
          : {
            ...(session.remoteHostId ? sshTokenAttribution : tokenAttribution(piModelBilling(turnContext, model).billing, turnContext)),
            ...(!piSegmentsReliable || !groupedSegments.get(model)?.segments.every(segment =>
              segment.model && (!session.remoteHostId || segment.modelConfirmed !== false))
              ? { modelUnconfirmed: true } : {}),
          };
        const perModelTokens = piSegmentsReliable
          ? [...groupedSegments].map(([model, group]) => ({ model, ...group.tokens, ...piModelBilling(turnContext, model).billing }))
          : undefined;
        const trace = (rawUsage as { generationTrace?: unknown }).generationTrace;
        const usageOnlyDetails = buildTurnUsageDetails({
          ...billing,
          perModelTokens,
          ...tokens,
          model: groupedSegments.size === 1 ? [...groupedSegments.keys()][0] : undefined,
          models: [...groupedSegments.keys()],
          durationMs,
          turnDurationMs,
          steps,
          stepContextTokens,
          trace,
        });

        // 每个模型组的用量行只写一次:catch 只补写正常分支尚未发起的组。后续消息 /
        // 调度落库失败也会落进 catch,不能再重放已写过的组(会让任务与模型用量翻倍)。
        const recordedModels = new Set<string>();
        try {
          const pricing =
            billingRoute === 'xd-gateway'
              ? await getGatewayModelPricingForModel()
              : getReferenceModelPricing();
          const actualMonies: RegionalMoney[] = [];
          const estimatedMonies: RegionalMoney[] = [];
          const perModelCost: Array<{ model: string; money: RegionalMoney }> = [];
          const modelWrites: Promise<unknown>[] = [];
          const piOpaqueModelIds = turnContext.opaqueModelIdsByAgent?.pi;
          const isSelectedOpaque = Boolean(
            piOpaqueModelIds?.length &&
              (pricingModel === 'unknown' || piOpaqueModelIds.includes(pricingModel)),
          );
          for (const [model, group] of groupedSegments) {
            // Missing/incomplete request boundaries are explicitly unpriceable. A provider-
            // reported request cost may still win in resolveTurnCost; token × quote must not
            // collapse the whole turn into one synthetic long-context request.
            const pricingSegments = piSegmentsReliable
              ? group.segments.filter(segment => !segment.id?.startsWith('pi-unattributed:')) : [];
            let money: RegionalMoney | null = null;
            let subscriptionQuoteCurrency: MoneyCurrency | undefined;
            if (billingRoute === 'subscription') {
              const quote = (effectiveProvider
                ? getCodexProviderSubscriptionValuePrice(effectiveProvider, model, pricing, undefined, undefined, 'pi')
                : undefined) ?? getSubscriptionValuePriceFor('pi', model, pricing);
              subscriptionQuoteCurrency = quote?.currency;
              money = computePriceQuoteTurnMoney(
                group.tokens,
                quote ?? undefined,
                pricingSegments,
              );
            } else {
              const includesMainSessionModel =
                group.segments.length === 0 ||
                group.segments.some((segment) => !segment.id?.startsWith('pi-child:'));
              money = resolveTurnCost({
                rawModel: model,
                agent: 'pi',
                tokens: group.tokens,
                // Pi computes usage.cost from its local model catalog. For
                // BYOM/provider-api routes that is a reference estimate,
                // not a provider invoice. Let the provider quote path mark
                // it as value-estimate instead of recording it as actual.
                sdkCostDelta: billingRoute === 'provider-api' ? undefined : group.sdkCostUsd,
                pricing,
                context: {
                  providerId: sessionProvider,
                  billingRoute,
                  region: CURRENT_CINDY_REGION,
                  accessKind: turnContext.accessKind,
                  ...(includesMainSessionModel && pricingModel !== 'unknown'
                    ? { selectedModel: pricingModel }
                    : {}),
                  ...(includesMainSessionModel && isSelectedOpaque
                    ? { opaqueModelId: true }
                    : {}),
                  opaqueModelIds: piOpaqueModelIds,
                  ...(turnContext.officialAnthropicApi !== undefined
                    ? { officialAnthropicApi: turnContext.officialAnthropicApi }
                    : {}),
                  ...(turnContext.officialAnthropicModels !== undefined
                    ? { officialAnthropicModels: turnContext.officialAnthropicModels }
                    : {}),
                },
                segments: pricingSegments,
              }).money;
            }
            if (money?.amount) {
              perModelCost.push({ model, money });
              (money.kind === 'actual-cost' ? actualMonies : estimatedMonies).push(money);
            }
            if (
              !session.remoteHostId &&
              !session.agentDeviceId &&
              (billingRoute === 'subscription' || (billingRoute === 'provider-api' && effectiveProvider && effectiveProvider !== 'xd'))
            ) {
              const directBridge = !isCustomProviderRoute && isSubscriptionDirectRoute(model);
              recordSubscriptionCapacityTurn({
                sessionId: session.id,
                agentKind: 'pi',
                providerId: directBridge ? null : effectiveProvider,
                model,
                billingRoute: billingRoute === 'subscription' ? 'subscription' : 'provider-api',
                money,
                tokens: group.tokens,
                atMs: recordedAt,
              });
            }
            const modelUsageKey = isSubscriptionValue ? piSubscriptionUsageModelKey(model) : model;
            const modelRowMoney =
              money?.kind === 'actual-cost'
                ? money
                : isSubscriptionValue
                  ? (money ?? deps.unpricedSubscriptionValueMarker(subscriptionQuoteCurrency))
                  : null;
            recordedModels.add(model);
            if (!identified) modelWrites.push(
              recordModelTurnUsage({
                sessionId: session.id,
                agentKind: 'pi',
                attribution: attributionFor(model), recordedAt,
                model: modelUsageKey,
                // daily_model_usage has no money-kind column. Subscription
                // rows recover value-estimate from their suffix; other
                // reference estimates must stay message-only or they would
                // be reconstructed later as actual spend.
                money: modelRowMoney,
                inputTokensDelta: group.tokens.inputTokens,
                outputTokensDelta: group.tokens.outputTokens,
                cacheReadTokensDelta: group.tokens.cacheReadTokens,
                cacheCreateTokensDelta: group.tokens.cacheCreateTokens,
              }),
            );
          }
          await Promise.allSettled(modelWrites);
          void rebroadcastTodaySpend();
          const actualAmounts = sumMoneyByCurrency(actualMonies);
          const estimatedAmounts = sumMoneyByCurrency(estimatedMonies);
          const messageMoney = actualAmounts[0] ?? estimatedAmounts[0];
          const turnUsageDetails = buildTurnUsageDetails({
            ...billing,
            perModelTokens,
            ...tokens,
            model: groupedSegments.size === 1 ? [...groupedSegments.keys()][0] : undefined,
            models: [...groupedSegments.keys()],
            perModelCost,
            durationMs,
            turnDurationMs,
            steps,
            stepContextTokens,
            trace,
          });
          if (!identified) {
            for (const amount of actualAmounts) {
              await recordTurnSpend(amount);
              await recordSessionTurnSpend(session.id, amount);
            }
          }
          if (messageMoney) {
            const changedScheduleId = await recordSchedulerTurnCost({
              sessionId: session.id,
              clientId: turnAssistantPersistId,
              money: messageMoney,
              actualAmounts,
              estimatedAmounts,
              turnUsageDetails,
              turnOrigin: event.turnOrigin,
            });
            if (changedScheduleId) broadcastSchedulerChanged(changedScheduleId);
          } else if (turnAssistantPersistId && turnUsageDetails) {
            await recordTurnUsageOnMessage({
              sessionId: session.id,
              clientId: turnAssistantPersistId,
              turnUsageDetails,
            });
          }
        } catch {
          // Price/catalog failure must not lose token/cache facts.
          const writes = (identified ? [] : [...groupedSegments])
            .filter(([model]) => !recordedModels.has(model))
            .map(([model, group]) =>
              recordModelTurnUsage({
                sessionId: session.id,
                agentKind: 'pi',
                attribution: attributionFor(model), recordedAt,
                model: isSubscriptionValue ? piSubscriptionUsageModelKey(model) : model,
                money: isSubscriptionValue ? deps.unpricedSubscriptionValueMarker() : undefined,
                inputTokensDelta: group.tokens.inputTokens,
                outputTokensDelta: group.tokens.outputTokens,
                cacheReadTokensDelta: group.tokens.cacheReadTokens,
                cacheCreateTokensDelta: group.tokens.cacheCreateTokens,
              }),
            );
          await Promise.allSettled(writes);
          void rebroadcastTodaySpend();
          if (turnAssistantPersistId && usageOnlyDetails) {
            await recordTurnUsageOnMessage({
              sessionId: session.id,
              clientId: turnAssistantPersistId,
              turnUsageDetails: usageOnlyDetails,
            });
          }
        }

        if (!session.remoteHostId && sessionProvider && sessionProvider !== 'xd') {
          recordProviderAccountActivity(sessionProvider);
        }
        if (effectiveProvider && isOpenAiSubscriptionProviderId(effectiveProvider)) {
          triggerCodexAccountUsageRefresh(effectiveProvider);
        } else if (isClaudeSubscriptionProviderId(effectiveProvider)) {
          triggerClaudeSubscriptionUsageRefresh(effectiveProvider ?? undefined);
        } else if (isXaiSubscriptionProviderId(effectiveProvider)) {
          triggerXaiSubscriptionUsageRefresh(effectiveProvider ?? undefined);
        } else if (effectiveProvider === 'xd' || effectiveProvider == null) {
          void triggerClaudeAccountUsageRefresh();
        }
      })();
      trackPiUsageWrite(capacityBooking);
      return capacityBooking;
    }
  }
}
