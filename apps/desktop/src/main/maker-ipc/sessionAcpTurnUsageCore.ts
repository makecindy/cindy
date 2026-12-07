import { isTerminalAgentErrorEvent, type AgentEvent, type Session } from '@cindy/maker-core';
import { sumMoneyByCurrency, type RegionalMoney } from '../../shared/regionalMoney.js';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { mayRecordTurnUsage } from '../usage/turnUsageAdmission.js';
import {
  rebroadcastTodaySpend,
  recordModelTurnUsage,
  recordSchedulerTurnCost,
  recordSubscriptionCapacityTurn,
  recordTurnUsageOnMessage,
} from './turnUsagePorts.js';
import type { UsageAttribution } from '../localDb/worker/opHandlers/modelUsageTx.js';
import { takeCompanyTurn } from '../usage/companyTokenFacts.js';
import { OTHER_PLUGIN } from '../product-token-usage/dimensions.js';

function referenceValue(raw: unknown, tokens: number[]): RegionalMoney | undefined {
  if (!raw || typeof raw !== 'object') return;
  const price = raw as Record<string, unknown>;
  if (price.currency !== 'USD' && price.currency !== 'CNY') return;
  const rates = [price.inputPerMtok, price.outputPerMtok, price.cacheReadPerMtok, price.cacheWritePerMtok];
  let amount = 0;
  for (const [index, count] of tokens.entries()) {
    if (count === 0) continue;
    const rate = rates[index];
    if (!isTokenCount(rate)) return;
    amount += count / 1_000_000 * rate;
  }
  if (!Number.isFinite(amount)) return;
  return { amount, currency: price.currency, approximate: true, kind: 'value-estimate', estimateReasons: ['reference-price'] };
}

const lastRecordedGeneration = new WeakMap<Session, number>();

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function positiveDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}
function usageDelta(raw: unknown) {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as { usage?: Record<string, unknown>; usageModel?: unknown; usagePrice?: unknown };
  if (!data.usage) return;
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = data.usage;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens) ||
      !isTokenCount(cacheReadTokens) || !isTokenCount(cacheCreationTokens)) return;
  const model = typeof data.usageModel === 'string' ? data.usageModel.trim() : '';
  return {
    model: model || 'unknown',
    money: model ? referenceValue(data.usagePrice, [inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens]) : undefined,
    inputTokensDelta: inputTokens,
    outputTokensDelta: outputTokens,
    cacheReadTokensDelta: cacheReadTokens,
    cacheCreateTokensDelta: cacheCreationTokens,
  };
}

export function recordSessionAcpTurnUsage(
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId?: string,
  tokenAttribution?: (model: string) => UsageAttribution,
  pluginEngine?: { providerId: string; engineName?: string },
): void {
  // The controller owns the task ledger even when another device hosts its engine.
  if (session.agentKind !== 'acp' || session.remoteHostId || event.runtimeRecovery) return;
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
  const total = usageDelta(data);
  if (!total) return;
  let deltas = [total];
  // Verification or multi-prompt continuations can change the model or quote.
  // The per-prompt receipts must collectively cover the reported total.
  if (Array.isArray(data.usageParts) && data.usageParts.length >= 2) {
    const parsed = data.usageParts.map(usageDelta);
    if (
      parsed.every((part): part is NonNullable<typeof part> => Boolean(part)) &&
      (['inputTokensDelta', 'outputTokensDelta', 'cacheReadTokensDelta', 'cacheCreateTokensDelta'] as const).every(
        key => parsed.reduce((sum, part) => sum + part[key], 0) === total[key],
      )
    ) {
      deltas = parsed;
    }
  }

  const generation = event.sessionTurnGeneration ?? session.getTurnGeneration();
  if (isPromptEnd) {
    if (generation <= (lastRecordedGeneration.get(session) ?? -1)) return;
    lastRecordedGeneration.set(session, generation);
  }

  const scope = captureDataOwnerBroadcastScope();
  // ACP has already separated cache tokens from input in the prompt response.
  if (!mayRecordTurnUsage()) return;
  const recordedAt = Date.now();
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
  const models = deltas.map(delta => delta.model).filter(model => model !== 'unknown');
  const acpProviderId = pluginEngine?.providerId ?? getSessionProvider(session.id) ?? undefined;
  const acpProviderName = pluginEngine?.engineName?.trim() || undefined;
  const turnUsageDetails = buildTurnUsageDetails({
    ...(acpProviderId ? { providerId: acpProviderId } : {}),
    ...(acpProviderName ? { providerName: acpProviderName } : {}),
    billingSource: 'subscription',
    inputTokens: total.inputTokensDelta,
    outputTokens: total.outputTokensDelta,
    cacheReadTokens: total.cacheReadTokensDelta,
    cacheCreateTokens: total.cacheCreateTokensDelta,
    model: models.length === 1 ? models[0] : undefined,
    models: models.length > 0 ? models : undefined,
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
  const estimatedAmounts = sumMoneyByCurrency(deltas.flatMap(delta => delta.money ? [delta.money] : []))
    .filter(money => money.amount >= 1e-10);
  const [money] = estimatedAmounts;
  if (money) {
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
