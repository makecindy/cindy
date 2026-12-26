import type { VideoSettlementDisplay } from '../shared/videoSettlementDisplay.js';
import { mayRecordTurnUsage, turnUsageBroadcastScope } from './usage/turnUsageAdmission.js';

import { BrowserWindow } from './usageBroadcastPorts.js';
import type { SendOrigin } from '@cindy/maker-core';

import type { MessageTurnCostPayload } from '../shared/turnCostPayload.js';
import {
  buildTurnUsageDetails,
  mergeTurnUsageDetailsForMessage,
  normalizeTurnUsageDetails,
  type TurnUsageDetails,
} from '../shared/turnUsageDetails.js';
import {
  patchMessageAgentMetaWithResult,
  readPriorUserRoundCost,
  type MessageAgentMetaPatchResult,
} from './usageBroadcastPorts.js';
import { enqueueDurableWrite } from './usageBroadcastPorts.js';
import { createLogger } from './logger.js';
import * as broadcastTap from './device-link/broadcast-tap.js';
import {
  applyScheduleRunCostMetaChange,
  recordScheduleRunCostDirect,
} from './scheduler-host/runCostLedger.js';
import {
  userRoundCostProjection,
  normalizeRegionalMoney,
  type RegionalMoney,
} from '../shared/regionalMoney.js';

const log = createLogger('turnCostBroadcaster');
type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;

export const MESSAGE_TURN_COST_CHANGED = 'usage:message-turn-cost';

export type { MessageTurnCostPayload } from '../shared/turnCostPayload.js';

export interface TurnCostDeps {
  patchAgentMeta(
    sessionId: string,
    clientId: string,
    patch: Record<string, unknown>,
  ): Promise<MessageAgentMetaPatchResult | null>;
  applyScheduleRunCostChange(
    previous: Record<string, unknown>,
    next: Record<string, unknown>,
  ): Promise<void>;
  readPriorUserRoundCost(sessionId: string, clientId: string): Promise<{
    targetCost?: RegionalMoney;
    targetUsage?: TurnUsageDetails;
    amounts?: RegionalMoney[];
    conversationAmounts?: RegionalMoney[];
    additionalCosts?: RegionalMoney[];
    videoSettlements?: VideoSettlementDisplay[];
    money: RegionalMoney | null;
    costUsd: number;
    hasEstimatedValue: boolean;
    isFirstUserRound?: boolean;
  }>;
  enqueue<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
  broadcast(payload: MessageTurnCostPayload): void;
  broadcastWithOwnerScope?(
    payload: MessageTurnCostPayload,
    ownerScope: OwnerScope,
  ): void;
}

function captureOwnerScope(): OwnerScope {
  return broadcastTap.captureDataOwnerBroadcastScope?.() ?? null;
}

function isOwnerScopeCurrent(scope: OwnerScope): boolean {
  return scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false;
}

export function broadcastTurnCostPayload(payload: MessageTurnCostPayload, ownerScope: OwnerScope): void {
  if (ownerScope === null) {
    broadcastTap.tapWindowBroadcast(MESSAGE_TURN_COST_CHANGED, payload);
  } else {
    broadcastTap.tapWindowBroadcast(
      MESSAGE_TURN_COST_CHANGED,
      payload,
      ownerScope.ownerStamp,
    );
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (ownerScope === null) {
        win.webContents.send(MESSAGE_TURN_COST_CHANGED, payload);
      } else {
        win.webContents.send(MESSAGE_TURN_COST_CHANGED, payload, ownerScope.ownerStamp);
      }
    }
  }
}

const defaultDeps: TurnCostDeps = {
  patchAgentMeta: patchMessageAgentMetaWithResult,
  applyScheduleRunCostChange: applyScheduleRunCostMetaChange,
  readPriorUserRoundCost,
  enqueue: enqueueDurableWrite,
  broadcast(payload) {
    broadcastTurnCostPayload(payload, null);
  },
  broadcastWithOwnerScope(payload, ownerScope) {
    broadcastTurnCostPayload(payload, ownerScope);
  },
};

async function patchAgentMetaPreservingTurnDuration(
  deps: Pick<TurnCostDeps, 'patchAgentMeta'>,
  sessionId: string,
  clientId: string,
  patch: Record<string, unknown>,
  turnUsageDetails: TurnUsageDetails | null | undefined,
): Promise<{
  result: MessageAgentMetaPatchResult;
  turnUsageDetails: TurnUsageDetails | null | undefined;
} | null> {
  const first = await deps.patchAgentMeta(sessionId, clientId, patch);
  if (!first) return null;
  if (!turnUsageDetails) return { result: first, turnUsageDetails };

  const previousUsage = normalizeTurnUsageDetails(first.previous.turnUsageDetails);
  if (!previousUsage) return { result: first, turnUsageDetails };
  const mergedUsage = mergeTurnUsageDetailsForMessage(previousUsage, turnUsageDetails);
  const needsMergePatch =
    (turnUsageDetails.totalTokens <= 0 && previousUsage.totalTokens > 0) ||
    (turnUsageDetails.outputTokens <= 0 && previousUsage.outputTokens > 0) ||
    (previousUsage.turnDurationMs ?? 0) > (turnUsageDetails.turnDurationMs ?? 0);
  if (!needsMergePatch) return { result: first, turnUsageDetails };
  const second = await deps.patchAgentMeta(sessionId, clientId, {
    turnUsageDetails: mergedUsage,
  });
  if (!second) return { result: first, turnUsageDetails };
  return {
    result: { previous: first.previous, next: second.next },
    turnUsageDetails: mergedUsage,
  };
}

function withFirstUserRound(
  details: TurnUsageDetails | null | undefined,
  isFirstUserRound: boolean | undefined,
): TurnUsageDetails | null | undefined {
  return details && isFirstUserRound ? { ...details, firstUserRound: true } : details;
}

export async function recordTurnCostOnMessage(
  args: {
    sessionId: string;
    clientId: string;
    money: RegionalMoney;
    turnUsageDetails?: TurnUsageDetails | null;
    turnOrigin?: SendOrigin;
  },
  deps: TurnCostDeps = defaultDeps,
): Promise<boolean> {
  const { sessionId, clientId, money, turnUsageDetails, turnOrigin } = args;
  if (!sessionId || !clientId) return false;
  const normalized = normalizeRegionalMoney(money);
  if (!normalized || normalized.amount < 1e-10) return false;
  let ownerScope = captureOwnerScope();
  try {
    let userTurnMoney = normalized;
    let userTurnCostIsEstimate = normalized.kind === 'value-estimate';
    let persistedTurnUsageDetails = turnUsageDetails;
    const patched = await deps.enqueue(`turn-cost:${sessionId}:${clientId}`, async () => {
      const prior = await deps.readPriorUserRoundCost(sessionId, clientId);
      const round = userRoundCostProjection(prior, normalized, turnUsageDetails);
      const roundDetails = round?.userTurnAmounts || round?.userTurnConversationAmounts
        ? buildTurnUsageDetails({ ...turnUsageDetails, userTurnAmounts: round.userTurnAmounts,
            userTurnConversationAmounts: round.userTurnConversationAmounts }) : turnUsageDetails;
      const detailsWithAdditional = withFirstUserRound(prior.additionalCosts?.length || prior.videoSettlements?.length
        ? { ...(roundDetails ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
            cacheCreateTokens: 0, totalTokens: 0, cacheHitRate: null }), additionalCosts: prior.additionalCosts, videoSettlements: prior.videoSettlements }
        : roundDetails, prior.isFirstUserRound);
      userTurnMoney = round?.money ?? normalized;
      userTurnCostIsEstimate = round?.isEstimate ?? (normalized.kind === 'value-estimate');
      const patch: Record<string, unknown> = {
        turnCost: normalized,
        turnCostIsEstimate: normalized.kind === 'value-estimate',
        userTurnCost: userTurnMoney,
        userTurnCostIsEstimate,
      };
      if (normalized.currency === 'USD') {
        patch.turnCostUsd = normalized.amount;
      }
      if (userTurnMoney.currency === 'USD') {
        patch.userTurnCostUsd = userTurnMoney.amount;
      }
      if (turnOrigin?.kind === 'scheduler' && typeof turnOrigin.runId === 'string' && turnOrigin.runId) {
        patch.origin = turnOrigin;
      }
      if (detailsWithAdditional) patch.turnUsageDetails = detailsWithAdditional;
      const patchedMeta = await patchAgentMetaPreservingTurnDuration(
        deps,
        sessionId,
        clientId,
        patch,
        detailsWithAdditional,
      );
      if (!patchedMeta) return null;
      const { result } = patchedMeta;
      persistedTurnUsageDetails = patchedMeta.turnUsageDetails;
      try {
        await deps.applyScheduleRunCostChange(result.previous, result.next);
      } catch (err) {
        log.warn('schedule run cost update failed:', err instanceof Error ? err.message : String(err));
      }
      return result;
    });
    if (!patched) return false;
    ownerScope = turnUsageBroadcastScope(ownerScope, captureOwnerScope);
    if (!mayRecordTurnUsage() || !isOwnerScopeCurrent(ownerScope)) return true;
    const payload: MessageTurnCostPayload = {
      sessionId,
      clientId,
      turnMoney: normalized,
      ...(normalized.currency === 'USD' ? { turnCostUsd: normalized.amount } : {}),
      turnCostIsEstimate: normalized.kind === 'value-estimate',
      userTurnMoney,
      ...(userTurnMoney.currency === 'USD' ? { userTurnCostUsd: userTurnMoney.amount } : {}),
      userTurnCostIsEstimate,
      ...(persistedTurnUsageDetails ? { turnUsageDetails: persistedTurnUsageDetails } : {}),
    };
    try {
      if (deps.broadcastWithOwnerScope) {
        deps.broadcastWithOwnerScope(payload, ownerScope);
      } else {
        deps.broadcast(payload);
      }
    } catch (err) {
      log.warn('recordTurnCostOnMessage broadcast failed:', err instanceof Error ? err.message : String(err));
    }
    return true;
  } catch (err) {
    log.warn('recordTurnCostOnMessage failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export type TurnUsageDeps = Pick<
  TurnCostDeps,
  | 'patchAgentMeta'
  | 'enqueue'
  | 'broadcast'
  | 'broadcastWithOwnerScope'
  | 'readPriorUserRoundCost'
>;

export async function recordTurnUsageOnMessage(
  args: {
    sessionId: string;
    clientId: string;
    turnUsageDetails?: TurnUsageDetails | null;
    turnOrigin?: SendOrigin;
  },
  deps: TurnUsageDeps = defaultDeps,
): Promise<boolean> {
  const { sessionId, clientId, turnUsageDetails, turnOrigin } = args;
  if (!sessionId || !clientId || !turnUsageDetails) return false;
  let ownerScope = captureOwnerScope();
  try {
    let persistedTurnUsageDetails = turnUsageDetails;
    const outcome = await deps.enqueue(`turn-usage:${sessionId}:${clientId}`, async () => {
      const prior = await deps.readPriorUserRoundCost(sessionId, clientId);
      const previous = prior.targetUsage;
      const usage = previous && !turnUsageDetails.perModelCost
        ? {
            ...(previous.actualAmounts && { actualAmounts: previous.actualAmounts }),
            ...(previous.estimatedAmounts && { estimatedAmounts: previous.estimatedAmounts }),
            ...turnUsageDetails,
          }
        : turnUsageDetails;
      const round = prior.targetCost
        ? userRoundCostProjection(prior, prior.targetCost, {
            perModelCost: previous?.perModelCost,
            ...usage,
          })
        : null;
      const amounts = round?.userTurnAmounts ?? prior.amounts;
      const conversationAmounts = round?.userTurnConversationAmounts ?? prior.conversationAmounts;
      const userTurnCostIsEstimate = round?.isEstimate ?? prior.hasEstimatedValue;
      const detailsWithAdditional = withFirstUserRound({
        ...usage,
        ...(prior.additionalCosts?.length && { additionalCosts: prior.additionalCosts }),
        ...(prior.videoSettlements?.length && { videoSettlements: prior.videoSettlements }),
        ...(amounts && { userTurnAmounts: amounts }),
        ...(conversationAmounts && { userTurnConversationAmounts: conversationAmounts }),
      },
      prior.isFirstUserRound) ?? turnUsageDetails;
      const userTurnMoney = round?.money ?? (prior.money && prior.money.amount > 0 ? prior.money : null);
      const patch: Record<string, unknown> = { turnUsageDetails: detailsWithAdditional };
      if (turnOrigin?.kind === 'scheduler' && turnOrigin.runId) {
        patch.origin = turnOrigin;
      }
      if (userTurnMoney) {
        patch.userTurnCost = userTurnMoney;
        patch.userTurnCostIsEstimate = userTurnCostIsEstimate;
        if (userTurnMoney.currency === 'USD') {
          patch.userTurnCostUsd = userTurnMoney.amount;
        }
      }
      const patchedMeta = await patchAgentMetaPreservingTurnDuration(
        deps,
        sessionId,
        clientId,
        patch,
        detailsWithAdditional,
      );
      if (!patchedMeta) return null;
      persistedTurnUsageDetails = patchedMeta.turnUsageDetails ?? turnUsageDetails;
      return { userTurnMoney, userTurnCostIsEstimate };
    });
    if (!outcome) return false;
    ownerScope = turnUsageBroadcastScope(ownerScope, captureOwnerScope);
    if (!mayRecordTurnUsage() || !isOwnerScopeCurrent(ownerScope)) return true;
    try {
      const { userTurnMoney, userTurnCostIsEstimate } = outcome;
      const payload: MessageTurnCostPayload = {
        sessionId,
        clientId,
        turnUsageDetails: persistedTurnUsageDetails,
        ...(userTurnMoney
          ? {
              userTurnMoney,
              ...(userTurnMoney.currency === 'USD'
                ? { userTurnCostUsd: userTurnMoney.amount }
                : {}),
              userTurnCostIsEstimate,
            }
          : {}),
      };
      if (deps.broadcastWithOwnerScope) {
        deps.broadcastWithOwnerScope(payload, ownerScope);
      } else {
        deps.broadcast(payload);
      }
    } catch (err) {
      log.warn(
        'recordTurnUsageOnMessage broadcast failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
    return true;
  } catch (err) {
    log.warn(
      'recordTurnUsageOnMessage failed:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

export interface SchedulerTurnCostFallbackDeps {
  recordOnMessage: typeof recordTurnCostOnMessage;
  recordDirect: typeof recordScheduleRunCostDirect;
}

const defaultSchedulerTurnCostFallbackDeps: SchedulerTurnCostFallbackDeps = {
  recordOnMessage: recordTurnCostOnMessage,
  recordDirect: recordScheduleRunCostDirect,
};

export async function recordSchedulerTurnCost(
  args: {
    sessionId: string;
    clientId?: string;
    money: RegionalMoney;
    actualAmounts?: RegionalMoney[];
    estimatedAmounts?: RegionalMoney[];
    turnUsageDetails?: TurnUsageDetails | null;
    turnOrigin?: SendOrigin;
    requireMessage?: true;
  },
  deps: SchedulerTurnCostFallbackDeps = defaultSchedulerTurnCostFallbackDeps,
): Promise<string | null> {
  const { clientId, turnOrigin, actualAmounts, estimatedAmounts, requireMessage, ...segment } = args;
  const mixedActuals = actualAmounts && actualAmounts.length > 1;
  const includeEstimates = estimatedAmounts?.length && (estimatedAmounts.length > 1 || args.money.kind === 'actual-cost');
  const details = mixedActuals || includeEstimates
    ? buildTurnUsageDetails({ ...args.turnUsageDetails, ...(mixedActuals && { actualAmounts }),
        ...(includeEstimates && { estimatedAmounts }) })
    : args.turnUsageDetails;
  if (clientId) {
    const recorded = await deps.recordOnMessage({
      ...segment,
      turnOrigin,
      turnUsageDetails: details,
      clientId,
    });
    if (recorded) return null;
  }
  if (
    requireMessage ||
    turnOrigin?.kind !== 'scheduler' ||
    typeof turnOrigin.runId !== 'string' ||
    !turnOrigin.runId
  ) {
    return null;
  }
  try {
    if (!mayRecordTurnUsage()) return null;
    return await deps.recordDirect({
      runId: turnOrigin.runId,
      money: args.money,
      ...((estimatedAmounts?.length ?? 0) > 0 && { estimatedAmounts }),
    });
  } catch (err) {
    log.warn('recordSchedulerTurnCost fallback failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function codexUsageToTokens(usage: {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
}): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number } {
  return {
    inputTokens: usage.promptTokens || 0,
    outputTokens: usage.completionTokens || 0,
    cacheReadTokens: usage.cachedTokens || 0,
    cacheCreateTokens: usage.cacheCreationTokens || 0,
  };
}

export function piUsageToTokens(usage: {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number } {
  return {
    inputTokens: Number(usage.inputTokens) || 0,
    outputTokens: Number(usage.outputTokens) || 0,
    cacheReadTokens: Number(usage.cacheReadTokens) || 0,
    cacheCreateTokens: Number(usage.cacheCreationTokens) || 0,
  };
}
