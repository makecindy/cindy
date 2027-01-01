import { sharedTurnReceipt } from '../remote-agent/sharedTurnValue.js';
import { companyModelTokens, takeCompanyTurn, type CaptureCompanyUsage } from '../usage/companyTokenFacts.js';
import { captureSessionTurnUsageContext, captureTurnUsageContext, sshTokenAttribution, tokenAttribution, turnBillingSource, type TurnUsageContext } from './turnUsageContextCore.js';
import { isTerminalAgentErrorEvent, type AgentEvent, type Session } from '@cindy/maker-core';

import { aggregateTurnUsageDetails, buildTurnUsageDetails, type TurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';

import { readClaudeApiKey } from './turnUsagePorts.js';
import { getCodexProxyAuthInjection } from './turnUsagePorts.js';
import { recordSessionTurnSpend, recordSessionTurnTokens } from './turnUsagePorts.js';
import {
  recordSchedulerTurnCost,
  recordTurnUsageOnMessage,
} from './turnUsagePorts.js';
import { triggerClaudeAccountUsageRefresh } from './turnUsagePorts.js';
import { getGatewayModelPricingForModel, getModelPriceQuote } from './turnUsagePorts.js';
import {
  getCodexProviderSubscriptionValuePrice,
  getReferenceModelPricing,
  getSubscriptionDirectValuePrice,
} from '../usage/referenceModelPricingCore.js';
import { codexApiUsageModelKey, codexSubscriptionUsageModelKey } from '../usage/usageModelKeys.js';
import {
  computePriceQuoteTurnMoney,
  normalizeTurnUsageSegments,
  normalizeModelIdForPricing,
  sumTurnUsageSegments,
} from '../usage/turnCostCalculator.js';
import { isExclusiveXaiModelId } from '../../shared/subscriptionModels.js';
import { isByokProviderId, isCodexGatewayWireModel } from '@cindy/model-providers';
import { sumMoneyByCurrency, type MoneyCurrency, type RegionalMoney } from '../../shared/regionalMoney.js';
import { recordProviderAccountActivity, recordSubscriptionCapacityTurn, triggerClaudeSubscriptionUsageRefresh, triggerXaiSubscriptionUsageRefresh } from './turnUsagePorts.js';
import { isClaudeSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import {
  rebroadcastCodexTodayUsage,
  recordCodexTurnUsage,
  recordModelTurnUsage,
  recordTurnSpend,
} from './turnUsagePorts.js';
import { broadcastSchedulerChanged } from './turnUsagePorts.js';
import type { TurnUsageSegment } from '../usage/turnCostCalculator.js';

export interface RecordSessionCodexTurnUsageDeps {
  readonly turnUsageContextBySession: Map<string, TurnUsageContext>;
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly readSessionModelForUsage: (sessionId: string) => Promise<string>;
  readonly unpricedSubscriptionValueMarker: (currency?: MoneyCurrency) => RegionalMoney;
}

function safeGetReferenceModelPricing(): ReturnType<typeof getReferenceModelPricing> | null {
  try {
    return getReferenceModelPricing();
  } catch {
    return null;
  }
}

function priceByokSegments(
  pricing: Parameters<typeof getModelPriceQuote>[0],
  providerId: string,
  pricingModel: string,
  segments: readonly TurnUsageSegment[],
): RegionalMoney | null {
  if (!segments.length) return null;
  const groups = new Map<string, TurnUsageSegment[]>();
  for (const segment of segments) {
    const requestModel = segment.requestModel ?? pricingModel;
    const group = groups.get(requestModel) ?? [];
    group.push(segment);
    groups.set(requestModel, group);
  }
  const amounts: RegionalMoney[] = [];
  for (const [requestModel, group] of groups) {
    const price = getModelPriceQuote(pricing, providerId, requestModel, 'codex');
    const money = computePriceQuoteTurnMoney(sumTurnUsageSegments(group), price, group);
    if (!money) return null;
    amounts.push(money);
  }
  const summed = sumMoneyByCurrency(amounts);
  return summed.length === 1 ? summed[0] : null;
}

function priceReferenceChildSegments(
  pricing: Parameters<typeof getModelPriceQuote>[0],
  providerId: string,
  pricingModel: string,
  segments: readonly TurnUsageSegment[],
): { money: RegionalMoney; perModelCost: NonNullable<TurnUsageDetails['perModelCost']> } | null {
  if (!segments.length) return null;
  const groups = new Map<string, TurnUsageSegment[]>();
  for (const segment of segments) {
    const model = segment.model ?? pricingModel;
    const group = groups.get(model) ?? [];
    group.push(segment);
    groups.set(model, group);
  }
  const amounts: RegionalMoney[] = [];
  const perModelCost: NonNullable<TurnUsageDetails['perModelCost']> = [];
  for (const [model, group] of groups) {
    const money = isByokProviderId(providerId)
      ? priceByokSegments(pricing, providerId, pricingModel, group)
      : computePriceQuoteTurnMoney(sumTurnUsageSegments(group),
          getModelPriceQuote(pricing, providerId, normalizeModelIdForPricing(model), 'codex'), group);
    if (!money) return null;
    amounts.push(money);
    perModelCost.push({ model, money });
  }
  const summed = sumMoneyByCurrency(amounts);
  return summed.length === 1 ? { money: summed[0], perModelCost } : null;
}

interface ReferenceChildTurn {
  segments: TurnUsageSegment[];
  ids: Set<string>;
  write: Promise<void>;
  settled?: {
    clientId: string;
    providerId: string;
    pricingModel: string;
    pricing: Parameters<typeof getModelPriceQuote>[0];
    mainMoney: RegionalMoney;
    estimatedAmounts: RegionalMoney[];
    details: TurnUsageDetails | null;
    turnOrigin?: AgentEvent['turnOrigin'];
  };
}

const referenceChildTurns = new WeakMap<Session, Map<string, ReferenceChildTurn>>();

function referenceChildTurn(session: Session, rootTurnId: string): ReferenceChildTurn {
  let turns = referenceChildTurns.get(session);
  if (!turns) {
    turns = new Map();
    referenceChildTurns.set(session, turns);
  }
  const existing = turns.get(rootTurnId);
  if (existing) {
    turns.delete(rootTurnId);
    turns.set(rootTurnId, existing);
    return existing;
  }
  const state: ReferenceChildTurn = { segments: [], ids: new Set(), write: Promise.resolve() };
  turns.set(rootTurnId, state);
  if (turns.size > 64) turns.delete(turns.keys().next().value!);
  return state;
}

function recordReferenceChildTurn(session: Session, state: ReferenceChildTurn, requireMessage = true): Promise<void> {
  const settled = state.settled;
  if (!settled) return state.write;
  state.write = state.write.catch(() => undefined).then(async () => {
    const childPrice = state.segments.length
      ? priceReferenceChildSegments(settled.pricing, settled.providerId, settled.pricingModel, state.segments)
      : null;
    const childMoney = childPrice?.money;
    const estimatedAmounts = childMoney
      ? sumMoneyByCurrency([...settled.estimatedAmounts, childMoney])
      : settled.estimatedAmounts;
    const money = estimatedAmounts.find(amount => amount.currency === settled.mainMoney.currency)
      ?? settled.mainMoney;
    let details = settled.details;
    if (childPrice && details) {
      const childTokens = sumTurnUsageSegments(state.segments);
      const billing = { providerId: details.providerId, providerName: details.providerName,
        billingSource: details.billingSource };
      details = buildTurnUsageDetails({
        ...details,
        inputTokens: details.inputTokens + childTokens.inputTokens,
        outputTokens: details.outputTokens + childTokens.outputTokens,
        cacheReadTokens: details.cacheReadTokens + childTokens.cacheReadTokens,
        cacheCreateTokens: details.cacheCreateTokens + childTokens.cacheCreateTokens,
        perModelTokens: [
          ...(details.perModelTokens ?? [{ ...billing, model: details.model ?? settled.pricingModel,
            inputTokens: details.inputTokens, outputTokens: details.outputTokens,
            cacheReadTokens: details.cacheReadTokens, cacheCreateTokens: details.cacheCreateTokens }]),
          ...state.segments.map(segment => ({ ...billing, model: segment.model ?? settled.pricingModel,
            inputTokens: segment.inputTokens, outputTokens: segment.outputTokens,
            cacheReadTokens: segment.cacheReadTokens, cacheCreateTokens: segment.cacheCreateTokens })),
        ],
        perModelCost: [...(details.perModelCost ?? []),
          ...childPrice.perModelCost.map(row => ({ ...billing, ...row }))],
      });
    }
    const changedScheduleId = await recordSchedulerTurnCost({
      sessionId: session.id,
      clientId: settled.clientId,
      money,
      estimatedAmounts,
      ...(requireMessage ? { requireMessage: true as const } : {}),
      turnUsageDetails: details,
      turnOrigin: settled.turnOrigin,
    });
    if (changedScheduleId) broadcastSchedulerChanged(changedScheduleId);
  });
  return state.write;
}

const sharedContinuations = new WeakMap<Session, {
  generation: number;
  device: string;
  clientId: string;
  amounts: RegionalMoney[];
  recorded: Promise<TurnUsageDetails | null | undefined>;
}>();

const MAX_RECORDED_CODEX_RECEIPTS_PER_SESSION = 4096;
const recordedCodexReceiptIds = new WeakMap<Session, Set<string>>();
const companyTurnByContext = new WeakMap<TurnUsageContext, CaptureCompanyUsage | null>();

function rememberCodexReceiptId(session: Session, receiptId: string): boolean {
  let seen = recordedCodexReceiptIds.get(session);
  if (!seen) {
    seen = new Set<string>();
    recordedCodexReceiptIds.set(session, seen);
  }
  if (seen.has(receiptId)) return false;
  seen.add(receiptId);
  if (seen.size > MAX_RECORDED_CODEX_RECEIPTS_PER_SESSION) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  return true;
}

function getCompanyTurnRecorder(context: TurnUsageContext): CaptureCompanyUsage | undefined {
  if (companyTurnByContext.has(context)) return companyTurnByContext.get(context) ?? undefined;
  const record = takeCompanyTurn(context) ?? null;
  companyTurnByContext.set(context, record);
  return record ?? undefined;
}

function sumRawReasoningTokens(rawSegments: unknown, includeIds?: ReadonlySet<string>): number {
  if (!Array.isArray(rawSegments)) return 0;
  let total = 0;
  for (const entry of rawSegments) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { id?: unknown; reasoningTokens?: unknown };
    if (includeIds) {
      const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : undefined;
      if (id && !includeIds.has(id)) continue;
    }
    const count = Number(record.reasoningTokens);
    if (Number.isFinite(count) && count > 0) total += count;
  }
  return total;
}

interface CodexUsagePayload {
  execution?: {
    providerId?: string | null;
    credentialMode?: string | null;
    model?: string;
  };
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  segments?: unknown;
  durationMs?: number;
  turnDurationMs?: number;
  generationTrace?: unknown;
}

export function recordSessionCodexTurnUsage(
  deps: RecordSessionCodexTurnUsageDeps,
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId: string | undefined,
) {
  const isCodexReceiptEvent =
    event.type === 'account_usage' &&
    event.source === 'codex' &&
    (event.data as { type?: unknown } | undefined)?.type === 'codex/usage_receipt';
  const isCodexTerminalErrorWithUsage =
    isTerminalAgentErrorEvent(event) &&
    event.source === 'codex' &&
    Boolean((event.data as { usage?: unknown } | undefined)?.usage);
  if (isCodexReceiptEvent || isCodexTerminalErrorWithUsage) {
    const usage = (event.data as { usage?: CodexUsagePayload } | undefined)?.usage;
    if (!usage || typeof usage !== 'object') return;
    const isRemoteCodexSession = Boolean(session.remoteHostId || session.agentDeviceId);
    const rawSegments = normalizeTurnUsageSegments(usage.segments);
    const newSegments = rawSegments.filter((segment) =>
      segment.id ? rememberCodexReceiptId(session, segment.id) : true,
    );
    if (newSegments.length === 0) return;
    const newSegmentIds = new Set(
      newSegments.map((segment) => segment.id).filter((id): id is string => Boolean(id)),
    );
    const totals = sumTurnUsageSegments(newSegments);
    const reasoningTokens =
      newSegments.length === rawSegments.length
        ? (Number(usage.reasoningTokens) || sumRawReasoningTokens(usage.segments))
        : sumRawReasoningTokens(usage.segments, newSegmentIds);
    const totalTokens =
      totals.inputTokens +
      totals.outputTokens +
      totals.cacheReadTokens +
      totals.cacheCreateTokens;
    if (totalTokens === 0 && reasoningTokens === 0) return;

    const recordedAt = Date.now();
    const execution = !isRemoteCodexSession ? usage.execution : undefined;
    const capturedContext =
      deps.turnUsageContextBySession.get(session.id) ?? captureSessionTurnUsageContext(session, 'codex');
    const turnContext =
      execution &&
      (typeof execution.providerId === 'string' || execution.providerId === null) &&
      execution.providerId !== capturedContext.providerId
        ? captureTurnUsageContext(session.id, execution.providerId, 'codex')
        : capturedContext;
    const sessionProvider = turnContext.providerId;
    const receiptData = event.data as { isSubagent?: unknown; rootTurnId?: unknown } | undefined;
    const rootTurnId = typeof receiptData?.rootTurnId === 'string' &&
      receiptData.rootTurnId.length <= 256 && receiptData.rootTurnId.trim()
      ? receiptData.rootTurnId : null;
    if (isCodexReceiptEvent && !isRemoteCodexSession && sessionProvider && sessionProvider !== 'xd' &&
        receiptData?.isSubagent === true && rootTurnId) {
      const state = referenceChildTurn(session, rootTurnId);
      for (const segment of newSegments) {
        if (!segment.id?.startsWith('codex-child:') || state.ids.has(segment.id)) continue;
        state.ids.add(segment.id);
        state.segments.push(segment);
      }
      if (state.settled) void recordReferenceChildTurn(session, state).catch(() => undefined);
    }
    const isCustomProviderRoute = !isRemoteCodexSession && turnContext.isUserProviderRoute;
    const codexAuthInjection = execution
      ? execution.credentialMode === 'gateway-key'
        ? 'env-key'
        : execution.credentialMode === 'oauth-bearer'
          ? 'oauth-bearer'
          : null
      : isRemoteCodexSession
        ? null
        : getCodexProxyAuthInjection();
    const modelPromise =
      deps.turnModelPromiseBySession.get(session.id) ??
      deps.readSessionModelForUsage(session.id);

    recordCodexTurnUsage({
      promptTokens: totals.inputTokens,
      completionTokens: totals.outputTokens,
      reasoningTokens,
      cachedTokens: totals.cacheReadTokens,
      cacheCreationTokens: totals.cacheCreateTokens,
    });
    void recordSessionTurnTokens(session.id, totalTokens);

    return (async () => {
      let pricingModel = 'unknown';
      let turnModel = 'unknown';
      try {
        turnModel = execution?.model || await modelPromise.catch(() => 'unknown');
        pricingModel = normalizeModelIdForPricing(turnModel);
      } catch {
      }
      const isCodexBudgetRoute =
        (sessionProvider == null || sessionProvider === 'xd') &&
        isCodexGatewayWireModel(pricingModel);
      const isCodexXaiProviderRoute =
        (sessionProvider == null || sessionProvider === 'xai') &&
        isExclusiveXaiModelId(pricingModel);
      const isCodexOpenAiProviderRoute = sessionProvider == null || sessionProvider === 'openai';
      const hasGatewayKey = !isRemoteCodexSession && Boolean(readClaudeApiKey());
      const hasEffectiveGatewayRoute =
        !isRemoteCodexSession &&
        !isCustomProviderRoute &&
        (codexAuthInjection === 'env-key' ||
          isCodexBudgetRoute ||
          (sessionProvider === 'xd' && hasGatewayKey));
      const sessionProviderAccessKind = turnContext.accessKind;
      const isCodexSubscriptionAccessRoute =
        !isRemoteCodexSession &&
        sessionProvider != null &&
        sessionProvider !== 'xd' &&
        sessionProviderAccessKind === 'subscription' &&
        !hasEffectiveGatewayRoute;
      const isSubscriptionValue = !isRemoteCodexSession && (
        isCodexXaiProviderRoute ||
        isCodexSubscriptionAccessRoute ||
        (isCodexOpenAiProviderRoute &&
          codexAuthInjection === 'oauth-bearer' &&
          !hasEffectiveGatewayRoute));
      const usesReferencePriceEstimate =
        !isSubscriptionValue &&
        !isRemoteCodexSession &&
        !hasEffectiveGatewayRoute &&
        Boolean(sessionProvider && sessionProvider !== 'xd');
      const isByokReferencePrice = usesReferencePriceEstimate && isByokProviderId(sessionProvider);
      if (
        !isRemoteCodexSession &&
        execution?.credentialMode !== 'gateway-key' &&
        !hasEffectiveGatewayRoute &&
        sessionProvider !== 'xd' &&
        (isCodexSubscriptionAccessRoute ||
          codexAuthInjection === 'oauth-bearer' ||
          isCustomProviderRoute)
      ) {
        const record = getCompanyTurnRecorder(turnContext);
        if (record) {
          record(
            newSegments.flatMap((segment) =>
              segment.model
                ? [companyModelTokens(normalizeModelIdForPricing(segment.model), segment)]
                : [],
            ),
          );
        }
      }
      const billing = turnBillingSource(
        turnContext,
        isSubscriptionValue
          ? 'subscription'
          : hasEffectiveGatewayRoute
            ? 'xd-gateway'
            : usesReferencePriceEstimate
              ? 'provider-api'
              : 'unknown',
      );
      if (isSubscriptionValue && !billing.providerId) {
        billing.providerId = isCodexXaiProviderRoute ? 'xai' : 'openai';
      }
      const receiptDetails = buildTurnUsageDetails({
        ...billing,
        perModelTokens: newSegments.map((segment) => ({
          ...billing,
          ...segment,
          model: segment.model ?? turnModel,
        })),
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheCreateTokens: totals.cacheCreateTokens,
        model: turnModel,
      });
      const tokenRows = receiptDetails?.perModelTokens ?? [];
      const subscriptionValueProviderId =
        isCodexSubscriptionAccessRoute && sessionProvider != null ? sessionProvider : 'openai';
      const subscriptionPricing = isSubscriptionValue ? safeGetReferenceModelPricing() : null;
      await Promise.all(
        tokenRows.map(async (row) => {
          const rowModel = normalizeModelIdForPricing(row.model);
          let quotedMoney: RegionalMoney | null = null;
          let subscriptionMoney: RegionalMoney | undefined;
          if (isSubscriptionValue) {
            const rowIsBudgetRoute =
              (sessionProvider == null || sessionProvider === 'xd') &&
              isCodexGatewayWireModel(rowModel);
            const quoteModel = rowIsBudgetRoute ? rowModel : isCodexBudgetRoute ? pricingModel : rowModel;
            const price = subscriptionPricing
              ? isCodexXaiProviderRoute
                ? getSubscriptionDirectValuePrice(quoteModel, 'codex', subscriptionPricing)
                : getCodexProviderSubscriptionValuePrice(subscriptionValueProviderId, quoteModel, subscriptionPricing)
              : undefined;
            const rowSegments = newSegments.filter(
              (segment) => (segment.model ?? turnModel) === row.model,
            );
            quotedMoney = computePriceQuoteTurnMoney(row, price, rowSegments);
            subscriptionMoney = quotedMoney ?? deps.unpricedSubscriptionValueMarker(price?.currency);
          }
          await recordModelTurnUsage({
            sessionId: session.id,
            agentKind: 'codex',
            model: isRemoteCodexSession
              ? rowModel
              : isSubscriptionValue
                ? codexSubscriptionUsageModelKey(rowModel)
                : codexApiUsageModelKey(rowModel),
            recordedAt,
            attribution: session.agentDeviceId
              ? undefined
              : {
                  ...(session.remoteHostId ? sshTokenAttribution : tokenAttribution(row, turnContext)),
                  ...(!(
                    (execution || session.remoteHostId) &&
                    newSegments
                      .filter((segment) => (segment.model ?? turnModel) === row.model)
                      .every((segment) => segment.model && segment.modelConfirmed === true)
                  )
                    ? { modelUnconfirmed: true }
                    : {}),
                },
            money: subscriptionMoney,
            inputTokensDelta: row.inputTokens,
            outputTokensDelta: row.outputTokens,
            cacheReadTokensDelta: row.cacheReadTokens,
            cacheCreateTokensDelta: row.cacheCreateTokens,
          });
          if (!isRemoteCodexSession && isSubscriptionValue) {
            recordSubscriptionCapacityTurn({
              sessionId: session.id,
              agentKind: 'codex',
              providerId: isCodexXaiProviderRoute ? 'xai' : sessionProvider,
              model: rowModel,
              billingRoute: 'subscription',
              money: quotedMoney,
              tokens: row,
              atMs: recordedAt,
            });
          }
        }),
      ).finally(() => rebroadcastCodexTodayUsage());

      if (!isSubscriptionValue) {
        try {
          const pricing = hasEffectiveGatewayRoute
            ? await getGatewayModelPricingForModel()
            : usesReferencePriceEstimate
              ? getReferenceModelPricing()
              : null;
          const values: RegionalMoney[] = [];
          for (const row of tokenRows) {
            const rowModel = normalizeModelIdForPricing(row.model);
            const rowIsBudgetRoute =
              (sessionProvider == null || sessionProvider === 'xd') &&
              isCodexGatewayWireModel(rowModel);
            const quoteModel = rowIsBudgetRoute ? rowModel : isCodexBudgetRoute ? pricingModel : rowModel;
            const price = hasEffectiveGatewayRoute
              ? getModelPriceQuote(pricing, 'xd', quoteModel)
              : usesReferencePriceEstimate && !isByokReferencePrice
                ? getModelPriceQuote(pricing, sessionProvider, quoteModel, 'codex')
                : undefined;
            const rowSegments = newSegments.filter(
              (segment) => (segment.model ?? turnModel) === row.model,
            );
            const money = isByokReferencePrice
              ? priceByokSegments(pricing, sessionProvider, pricingModel, rowSegments)
              : computePriceQuoteTurnMoney(row, price, rowSegments);
            if (!isRemoteCodexSession && usesReferencePriceEstimate) {
              recordSubscriptionCapacityTurn({
                sessionId: session.id,
                agentKind: 'codex',
                providerId: isCodexXaiProviderRoute ? 'xai' : sessionProvider,
                model: rowModel,
                billingRoute: 'provider-api',
                money,
                tokens: row,
                atMs: recordedAt,
              });
            }
            if (!money) continue;
            if (price?.source === 'gateway') {
              await recordModelTurnUsage({
                sessionId: session.id,
                agentKind: 'codex',
                model: codexApiUsageModelKey(rowModel),
                recordedAt,
                money,
                inputTokensDelta: 0,
                outputTokensDelta: 0,
                cacheReadTokensDelta: 0,
                cacheCreateTokensDelta: 0,
              });
            }
            values.push(money);
          }
          const actualAmounts = sumMoneyByCurrency(values.filter((m) => m.kind === 'actual-cost'));
          for (const amount of actualAmounts) {
            void recordTurnSpend(amount);
            void recordSessionTurnSpend(session.id, amount);
          }
        } catch {
        }
      }
    })();
  }

  if (event.type === 'done' && event.source === 'codex') {
    let capacityBooking: Promise<unknown> | undefined;
    const recordedAt = Date.now();
    const rawTurnId = (event.data as { raw?: { id?: unknown } } | undefined)?.raw?.id;
    const rootTurnId = typeof rawTurnId === 'string' && rawTurnId.length <= 256 && rawTurnId.trim()
      ? rawTurnId : null;
    const capturedContext = deps.turnUsageContextBySession.get(session.id) ?? captureSessionTurnUsageContext(session, 'codex');
    deps.turnUsageContextBySession.delete(session.id);
    const isRemoteCodexSession = Boolean(session.remoteHostId || session.agentDeviceId);
    const usage = (event.data as { usage?: CodexUsagePayload } | undefined)?.usage;
    const execution = !isRemoteCodexSession ? usage?.execution : undefined;
    const turnContext = execution && (typeof execution.providerId === 'string' || execution.providerId === null)
      && execution.providerId !== capturedContext.providerId
      ? captureTurnUsageContext(session.id, execution.providerId, 'codex') : capturedContext;
    const sessionProvider = turnContext.providerId;
    const isCustomProviderRoute = !isRemoteCodexSession && turnContext.isUserProviderRoute;
    const codexAuthInjection = execution
      ? execution.credentialMode === 'gateway-key' ? 'env-key'
        : execution.credentialMode === 'oauth-bearer' ? 'oauth-bearer' : null
      : isRemoteCodexSession ? null : getCodexProxyAuthInjection();
    const modelPromise =
      deps.turnModelPromiseBySession.get(session.id) ?? deps.readSessionModelForUsage(session.id);
    deps.turnModelPromiseBySession.delete(session.id);
    if (usage && typeof usage === 'object') {
      const u = usage;
      const promptTokens = Number(u.promptTokens) || 0;
      const completionTokens = Number(u.completionTokens) || 0;
      const cachedTokens = Number(u.cachedTokens) || 0;
      const cacheCreationTokens = Number(u.cacheCreationTokens) || 0;
      const codexUsageSegments = normalizeTurnUsageSegments(u.segments);
      const codexSegmentTotals = sumTurnUsageSegments(codexUsageSegments);
      const codexSegmentsReliable =
        codexUsageSegments.length > 0 &&
        codexSegmentTotals.inputTokens === promptTokens &&
        codexSegmentTotals.outputTokens === completionTokens &&
        codexSegmentTotals.cacheReadTokens === cachedTokens &&
        codexSegmentTotals.cacheCreateTokens === cacheCreationTokens;
      const useSegmentModels = codexSegmentsReliable &&
        Boolean(execution || (session.remoteHostId && !session.agentDeviceId));
      const unrecordedSegments = codexSegmentsReliable
        ? codexUsageSegments.filter((segment) =>
            segment.id ? rememberCodexReceiptId(session, segment.id) : true,
          )
        : [];
      const allSegmentsAlreadyRecorded =
        codexSegmentsReliable && unrecordedSegments.length === 0;
      const partialReceiptOverlap =
        codexSegmentsReliable &&
        unrecordedSegments.length > 0 &&
        unrecordedSegments.length < codexUsageSegments.length;
      const unrecordedTotals = partialReceiptOverlap
        ? sumTurnUsageSegments(unrecordedSegments)
        : null;
      const ledgerPromptTokens = allSegmentsAlreadyRecorded
        ? 0
        : (unrecordedTotals?.inputTokens ?? promptTokens);
      const ledgerCompletionTokens = allSegmentsAlreadyRecorded
        ? 0
        : (unrecordedTotals?.outputTokens ?? completionTokens);
      const ledgerCachedTokens = allSegmentsAlreadyRecorded
        ? 0
        : (unrecordedTotals?.cacheReadTokens ?? cachedTokens);
      const ledgerCacheCreationTokens = allSegmentsAlreadyRecorded
        ? 0
        : (unrecordedTotals?.cacheCreateTokens ?? cacheCreationTokens);
      const unrecordedSegmentIds = partialReceiptOverlap
        ? new Set(unrecordedSegments.map((segment) => segment.id).filter((id): id is string => Boolean(id)))
        : undefined;
      const ledgerReasoningTokens = allSegmentsAlreadyRecorded
        ? 0
        : partialReceiptOverlap
          ? sumRawReasoningTokens(u.segments, unrecordedSegmentIds)
          : (Number(u.reasoningTokens) || 0);
      if (!allSegmentsAlreadyRecorded) {
        recordCodexTurnUsage(
          partialReceiptOverlap
            ? {
                promptTokens: ledgerPromptTokens,
                completionTokens: ledgerCompletionTokens,
                reasoningTokens: ledgerReasoningTokens,
                cachedTokens: ledgerCachedTokens,
                cacheCreationTokens: ledgerCacheCreationTokens,
              }
            : usage,
        );
        void recordSessionTurnTokens(
          session.id,
          ledgerPromptTokens +
            ledgerCompletionTokens +
            ledgerCachedTokens +
            ledgerCacheCreationTokens,
        );
      }
      const device = session.agentDeviceId;
      const receipt = device && !session.remoteHostId ? sharedTurnReceipt(event, session.id, device) : undefined;
      const prior = receipt ? sharedContinuations.get(session) : undefined;
      const sameTurn = prior && prior.generation === event.sessionTurnGeneration && prior.device === device ? prior : undefined;
      const messageId = turnAssistantPersistId || sameTurn?.clientId;
      const previousMessage = sameTurn?.clientId === messageId ? sameTurn : undefined;
      const sharedAmounts = receipt?.money
        ? sumMoneyByCurrency([...(previousMessage?.amounts ?? []), receipt.money])
        : previousMessage?.amounts;
      const recorded = (async () => {
        let pricingModel = 'unknown';
        let turnModel = 'unknown';
        try {
          turnModel = execution?.model || await modelPromise.catch(() => 'unknown');
          pricingModel = normalizeModelIdForPricing(turnModel);
        } catch {
        }
        const isCodexBudgetRoute =
          (sessionProvider == null || sessionProvider === 'xd') &&
          isCodexGatewayWireModel(pricingModel);
        const isCodexXaiProviderRoute =
          (sessionProvider == null || sessionProvider === 'xai') &&
          isExclusiveXaiModelId(pricingModel);
        const isCodexOpenAiProviderRoute = sessionProvider == null || sessionProvider === 'openai';
        const hasGatewayKey = !isRemoteCodexSession && Boolean(readClaudeApiKey());
        const hasEffectiveGatewayRoute =
          !isRemoteCodexSession &&
          !isCustomProviderRoute &&
          (codexAuthInjection === 'env-key' ||
            isCodexBudgetRoute ||
            (sessionProvider === 'xd' && hasGatewayKey));
        const sessionProviderAccessKind = turnContext.accessKind;
        const isCodexSubscriptionAccessRoute =
          !isRemoteCodexSession &&
          sessionProvider != null &&
          sessionProvider !== 'xd' &&
          sessionProviderAccessKind === 'subscription' &&
          !hasEffectiveGatewayRoute;
        const isSubscriptionValue = !isRemoteCodexSession && (
          isCodexXaiProviderRoute ||
          isCodexSubscriptionAccessRoute ||
          (isCodexOpenAiProviderRoute &&
            codexAuthInjection === 'oauth-bearer' &&
            !hasEffectiveGatewayRoute));
        const usesReferencePriceEstimate =
          !isSubscriptionValue &&
          !isRemoteCodexSession &&
          !hasEffectiveGatewayRoute &&
          Boolean(sessionProvider && sessionProvider !== 'xd');
        const isByokReferencePrice = usesReferencePriceEstimate && isByokProviderId(sessionProvider);
        if (!allSegmentsAlreadyRecorded && !isRemoteCodexSession && execution?.credentialMode !== 'gateway-key' &&
            !hasEffectiveGatewayRoute && sessionProvider !== 'xd' &&
            (isCodexSubscriptionAccessRoute || codexAuthInjection === 'oauth-bearer' || isCustomProviderRoute)) {
          const record = getCompanyTurnRecorder(turnContext);
          if (record && codexSegmentsReliable) {
            record(unrecordedSegments.flatMap(segment => segment.model
              ? [companyModelTokens(normalizeModelIdForPricing(segment.model), segment)] : []));
          } else if (record && execution?.model && u.segments === undefined) {
            record([{ model: pricingModel, input: promptTokens, output: completionTokens, cacheRead: cachedTokens, cacheWrite: cacheCreationTokens }]);
          }
        }
        const billing = turnBillingSource(turnContext, isSubscriptionValue ? 'subscription' : hasEffectiveGatewayRoute ? 'xd-gateway' : usesReferencePriceEstimate ? 'provider-api' : 'unknown');
        if (isSubscriptionValue && !billing.providerId) billing.providerId = isCodexXaiProviderRoute ? 'xai' : 'openai';
        const maxRequestInputTokens =
          codexSegmentsReliable && codexUsageSegments.every(segment => !segment.requestBoundaryUnknown)
            ? Math.max(
                0,
                ...codexUsageSegments.map(
                  segment => segment.inputTokens + segment.cacheReadTokens + segment.cacheCreateTokens,
                ),
              ) || undefined
            : undefined;
        const turnUsageDetails = buildTurnUsageDetails({
          ...billing,
          perModelTokens: useSegmentModels
            ? codexUsageSegments.map(segment => ({ ...billing, ...segment, model: segment.model ?? turnModel }))
            : [{ ...billing, model: turnModel, inputTokens: promptTokens, outputTokens: completionTokens, cacheReadTokens: cachedTokens, cacheCreateTokens: cacheCreationTokens }],
          inputTokens: promptTokens,
          outputTokens: completionTokens,
          cacheReadTokens: cachedTokens,
          cacheCreateTokens: cacheCreationTokens,
          model: turnModel,
          maxRequestInputTokens,
          durationMs: u.durationMs,
          turnDurationMs: u.turnDurationMs,
          trace: u.generationTrace,
        });
        const tokenRows = turnUsageDetails?.perModelTokens ?? [];
        const ledgerTokenRows = allSegmentsAlreadyRecorded
          ? []
          : partialReceiptOverlap
            ? (buildTurnUsageDetails({
                ...billing,
                perModelTokens: useSegmentModels
                  ? unrecordedSegments.map(segment => ({ ...billing, ...segment, model: segment.model ?? turnModel }))
                  : [{ ...billing, model: turnModel, inputTokens: ledgerPromptTokens, outputTokens: ledgerCompletionTokens, cacheReadTokens: ledgerCachedTokens, cacheCreateTokens: ledgerCacheCreationTokens }],
                inputTokens: ledgerPromptTokens,
                outputTokens: ledgerCompletionTokens,
                cacheReadTokens: ledgerCachedTokens,
                cacheCreateTokens: ledgerCacheCreationTokens,
                model: turnModel,
              })?.perModelTokens ?? [])
            : tokenRows;
        const subscriptionValueProviderId =
          isCodexSubscriptionAccessRoute && sessionProvider != null ? sessionProvider : 'openai';
        if (ledgerTokenRows.length > 0) {
          const ledgerSegmentsForConfirm = partialReceiptOverlap ? unrecordedSegments : codexUsageSegments;
          const subscriptionPricing = isSubscriptionValue ? safeGetReferenceModelPricing() : null;
          await Promise.all(ledgerTokenRows.map(row => {
            const rowModel = normalizeModelIdForPricing(row.model);
            let subscriptionMoney: RegionalMoney | undefined;
            if (isSubscriptionValue) {
              const quoteModel = isCodexBudgetRoute ? pricingModel : rowModel;
              const price = subscriptionPricing
                ? isCodexXaiProviderRoute
                  ? getSubscriptionDirectValuePrice(quoteModel, 'codex', subscriptionPricing)
                  : getCodexProviderSubscriptionValuePrice(subscriptionValueProviderId, quoteModel, subscriptionPricing)
                : undefined;
              const segments = codexSegmentsReliable
                ? execution
                  ? ledgerSegmentsForConfirm.filter(segment => (segment.model ?? turnModel) === row.model)
                  : ledgerSegmentsForConfirm
                : [];
              subscriptionMoney =
                computePriceQuoteTurnMoney(row, price, segments) ??
                deps.unpricedSubscriptionValueMarker(price?.currency);
            }
            return recordModelTurnUsage({
              sessionId: session.id, agentKind: 'codex',
              model: isRemoteCodexSession ? rowModel
                : isSubscriptionValue ? codexSubscriptionUsageModelKey(rowModel)
                  : codexApiUsageModelKey(rowModel),
              recordedAt, attribution: session.agentDeviceId ? undefined : {
                ...(session.remoteHostId ? sshTokenAttribution : tokenAttribution(row, turnContext)),
                ...(!(useSegmentModels && ledgerSegmentsForConfirm
                  .filter(segment => (segment.model ?? turnModel) === row.model)
                  .every(segment => segment.model && segment.modelConfirmed === true))
                  ? { modelUnconfirmed: true } : {}),
              },
              money: subscriptionMoney,
              inputTokensDelta: row.inputTokens, outputTokensDelta: row.outputTokens,
              cacheReadTokensDelta: row.cacheReadTokens, cacheCreateTokensDelta: row.cacheCreateTokens,
            });
          })).finally(() => rebroadcastCodexTodayUsage());
        }

        const priorDetails = sameTurn && await sameTurn.recorded;
        const messageDetails = previousMessage && priorDetails
          ? aggregateTurnUsageDetails([priorDetails, turnUsageDetails]) : turnUsageDetails;
        const recordCodexUsageOnly = async () => {
          if (!messageId) return;
          await recordTurnUsageOnMessage({
            sessionId: session.id,
            clientId: messageId,
            turnUsageDetails: messageDetails,
            ...(event.turnOrigin?.kind === 'scheduler' ? { turnOrigin: event.turnOrigin } : {}),
          });
        };
        try {
          const pricing = isSubscriptionValue
            ? getReferenceModelPricing()
            : hasEffectiveGatewayRoute
              ? await getGatewayModelPricingForModel()
              : usesReferencePriceEstimate
                ? getReferenceModelPricing()
                : null;
          const perModelCost = [];
          const ledgerCostValues: RegionalMoney[] = [];
          for (const row of tokenRows) {
            const rowModel = normalizeModelIdForPricing(row.model);
            const quoteModel = isCodexBudgetRoute ? pricingModel : rowModel;
            const price = isSubscriptionValue && isCodexXaiProviderRoute
              ? getSubscriptionDirectValuePrice(quoteModel, 'codex', pricing)
              : isSubscriptionValue
                ? getCodexProviderSubscriptionValuePrice(subscriptionValueProviderId, quoteModel, pricing)
                : hasEffectiveGatewayRoute
                  ? getModelPriceQuote(pricing, 'xd', quoteModel)
                  : usesReferencePriceEstimate && !isByokReferencePrice
                    ? getModelPriceQuote(pricing, sessionProvider, quoteModel, 'codex')
                    : undefined;
            const segments = codexSegmentsReliable
              ? execution
                ? codexUsageSegments.filter(segment => (segment.model ?? turnModel) === row.model)
                : codexUsageSegments
              : [];
            const money = isByokReferencePrice
              ? segments.length
                ? priceByokSegments(pricing, sessionProvider, pricingModel, segments)
                : computePriceQuoteTurnMoney(row,
                    getModelPriceQuote(pricing, sessionProvider, quoteModel, 'codex'))
              : computePriceQuoteTurnMoney(row, price, segments);
            if (!allSegmentsAlreadyRecorded && !partialReceiptOverlap && !isRemoteCodexSession && (isSubscriptionValue || usesReferencePriceEstimate)) {
              recordSubscriptionCapacityTurn({
                sessionId: session.id,
                agentKind: 'codex',
                providerId: isCodexXaiProviderRoute ? 'xai' : sessionProvider,
                model: rowModel,
                billingRoute: isSubscriptionValue ? 'subscription' : 'provider-api',
                money,
                tokens: row,
                atMs: recordedAt,
              });
            }
            if (!money) continue;
            if (!allSegmentsAlreadyRecorded && !partialReceiptOverlap && !isSubscriptionValue && price?.source === 'gateway') {
              await recordModelTurnUsage({
                sessionId: session.id,
                agentKind: 'codex',
                model: codexApiUsageModelKey(rowModel),
                recordedAt,
                money,
                inputTokensDelta: 0,
                outputTokensDelta: 0,
                cacheReadTokensDelta: 0,
                cacheCreateTokensDelta: 0,
              });
            }
            if (!allSegmentsAlreadyRecorded && !partialReceiptOverlap) {
              ledgerCostValues.push(money);
            }
            perModelCost.push({ ...billing, model: row.model, money });
          }
          if (partialReceiptOverlap) {
            for (const row of ledgerTokenRows) {
              const rowModel = normalizeModelIdForPricing(row.model);
              const quoteModel = isCodexBudgetRoute ? pricingModel : rowModel;
              const price = isSubscriptionValue && isCodexXaiProviderRoute
                ? getSubscriptionDirectValuePrice(quoteModel, 'codex', pricing)
                : isSubscriptionValue
                  ? getCodexProviderSubscriptionValuePrice(subscriptionValueProviderId, quoteModel, pricing)
                  : hasEffectiveGatewayRoute
                    ? getModelPriceQuote(pricing, 'xd', quoteModel)
                    : usesReferencePriceEstimate && !isByokReferencePrice
                      ? getModelPriceQuote(pricing, sessionProvider, quoteModel, 'codex')
                      : undefined;
              const segments = execution
                ? unrecordedSegments.filter(segment => (segment.model ?? turnModel) === row.model)
                : unrecordedSegments;
              const money = isByokReferencePrice
                ? segments.length
                  ? priceByokSegments(pricing, sessionProvider, pricingModel, segments)
                  : computePriceQuoteTurnMoney(row,
                      getModelPriceQuote(pricing, sessionProvider, quoteModel, 'codex'))
                : computePriceQuoteTurnMoney(row, price, segments);
              if (!isRemoteCodexSession && (isSubscriptionValue || usesReferencePriceEstimate)) {
                recordSubscriptionCapacityTurn({
                  sessionId: session.id,
                  agentKind: 'codex',
                  providerId: isCodexXaiProviderRoute ? 'xai' : sessionProvider,
                  model: rowModel,
                  billingRoute: isSubscriptionValue ? 'subscription' : 'provider-api',
                  money,
                  tokens: row,
                  atMs: recordedAt,
                });
              }
              if (!money) continue;
              if (!isSubscriptionValue && price?.source === 'gateway') {
                await recordModelTurnUsage({
                  sessionId: session.id,
                  agentKind: 'codex',
                  model: codexApiUsageModelKey(rowModel),
                  recordedAt,
                  money,
                  inputTokensDelta: 0,
                  outputTokensDelta: 0,
                  cacheReadTokensDelta: 0,
                  cacheCreateTokensDelta: 0,
                });
              }
              ledgerCostValues.push(money);
            }
          }
          const values = perModelCost.map(row => row.money);
          const actualAmounts = isSubscriptionValue ? [] : sumMoneyByCurrency(values.filter(m => m.kind === 'actual-cost'));
          const ledgerActualAmounts = isSubscriptionValue ? [] : sumMoneyByCurrency(ledgerCostValues.filter(m => m.kind === 'actual-cost'));
          const estimatedAmounts = isByokReferencePrice && perModelCost.length !== tokenRows.length
            ? []
            : sharedAmounts ?? sumMoneyByCurrency(values.filter(value => value.kind === 'value-estimate'));
          const money = actualAmounts[0] ?? estimatedAmounts[0];
          if (money && money.amount > 0) {
            if (turnUsageDetails && perModelCost.length) turnUsageDetails.perModelCost = perModelCost;
            for (const amount of ledgerActualAmounts) {
              void recordTurnSpend(amount);
              void recordSessionTurnSpend(session.id, amount);
            }
            if (usesReferencePriceEstimate && rootTurnId && messageId && sessionProvider && money.kind === 'value-estimate') {
              const state = referenceChildTurn(session, rootTurnId);
              state.settled = {
                clientId: messageId,
                providerId: sessionProvider,
                pricingModel,
                pricing,
                mainMoney: money,
                estimatedAmounts,
                details: messageDetails,
                turnOrigin: event.turnOrigin,
              };
              await recordReferenceChildTurn(session, state, false);
              return messageDetails;
            }
            const changedScheduleId = await recordSchedulerTurnCost({
              sessionId: session.id,
              clientId: messageId,
              money,
              ...(receipt && { requireMessage: true }),
              actualAmounts,
              estimatedAmounts,
              turnUsageDetails: messageDetails,
              turnOrigin: event.turnOrigin,
            });
            if (changedScheduleId) broadcastSchedulerChanged(changedScheduleId);
            return messageDetails;
          } else {
            await recordCodexUsageOnly();
            return messageDetails;
          }
        } catch {
          await recordCodexUsageOnly();
        }
      })();
      if (!allSegmentsAlreadyRecorded) capacityBooking = recorded;
      if (receipt && device && messageId && typeof event.sessionTurnGeneration === 'number' && isTurnContinuationBoundaryEvent(event)) {
        sharedContinuations.set(session, { generation: event.sessionTurnGeneration, device, clientId: messageId, amounts: sharedAmounts ?? [], recorded });
      } else {
        sharedContinuations.delete(session);
      }
    }
    if (!isRemoteCodexSession && sessionProvider && sessionProvider !== 'xd') {
      recordProviderAccountActivity(sessionProvider);
    }
    void modelPromise
      .then((model) => {
        if (isRemoteCodexSession) return;
        const hasGatewayKey = Boolean(readClaudeApiKey());
        if (isClaudeSubscriptionProviderId(sessionProvider)) {
          triggerClaudeSubscriptionUsageRefresh(sessionProvider ?? undefined);
          return;
        }
        if (isExclusiveXaiModelId(model)) {
          triggerXaiSubscriptionUsageRefresh(sessionProvider ?? undefined);
          return;
        }
        if (
          !isCustomProviderRoute &&
          !isExclusiveXaiModelId(model) &&
          (codexAuthInjection === 'env-key' ||
            isCodexGatewayWireModel(model) ||
            (sessionProvider === 'xd' && hasGatewayKey))
        ) {
          void triggerClaudeAccountUsageRefresh();
        }
      })
      .catch(() => {
        if (!isRemoteCodexSession && sessionProvider === 'xd' && readClaudeApiKey()) {
          void triggerClaudeAccountUsageRefresh();
        }
      });
    return capacityBooking;
  }
}
