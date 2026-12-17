import type { TaskDigestFailure } from './taskDigest.js';
import { decideProviderGroupFailure } from '../provider-group/failurePolicy.js';
import {
  botModelRouteIndex,
  nextBotModelRoute,
  normalizeBotModelChain,
  type BotModelRoute,
} from '../../shared/botModelChain.js';
import { agentSwitchKeepsContextHeadroom } from '../../shared/modelSwitchAssessment.js';

export interface FollowUpRouteInput {
  chain: unknown;
  current: Pick<BotModelRoute, 'harness' | 'model' | 'providerId'>;
  failure: TaskDigestFailure & { sdkError?: string; errorStatus?: number; codexErrorInfo?: string };
  visitedRoutes: readonly string[];
  sameHarnessOnly: boolean;
  contextTokens: number | null;
  currentContextWindow: number | null;
  windowOf(route: BotModelRoute): number | null;
}

export function suggestFollowUpRoute(input: FollowUpRouteInput): BotModelRoute | null {
  if (input.failure.phase === 'errored') {
    const decision = decideProviderGroupFailure(
      {
        message: input.failure.error ?? '',
        ...(input.failure.errorReason ? { reason: input.failure.errorReason } : {}),
        ...(input.failure.sdkError ? { sdkError: input.failure.sdkError } : {}),
        ...(typeof input.failure.errorStatus === 'number' ? { errorStatus: input.failure.errorStatus } : {}),
        ...(input.failure.codexErrorInfo ? { codexErrorInfo: input.failure.codexErrorInfo } : {}),
      },
      'run',
    );
    if (decision.action === 'stay') return null;
  }
  const chain = normalizeBotModelChain(input.chain);
  const index = botModelRouteIndex(chain, input.current);
  if (index < 0) return null;
  const matched = chain[index]!.providerId;
  if (matched && input.current.providerId && matched !== input.current.providerId) return null;
  return nextBotModelRoute(
    chain,
    input.current,
    input.visitedRoutes,
    (candidate) =>
      (!input.sameHarnessOnly || candidate.harness === input.current.harness)
      && agentSwitchKeepsContextHeadroom({
        contextTokens: input.contextTokens,
        currentContextWindow: input.currentContextWindow,
        targetContextWindow: input.windowOf(candidate),
      }),
  );
}

type UsageReading = { contextTokens: number; contextWindow: number } | null | undefined;

const positive = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

export function deriveFollowUpUsage(input: {
  live: UsageReading;
  closed: UsageReading;
  dbContextTokens: number | null | undefined;
}): { contextTokens: number | null; contextWindow: number | null } {
  const runtimeTokens = Math.max(positive(input.live?.contextTokens) ?? 0, positive(input.closed?.contextTokens) ?? 0);
  return {
    contextTokens: runtimeTokens > 0 ? Math.max(runtimeTokens, positive(input.dbContextTokens) ?? 0) : null,
    contextWindow: positive(input.live?.contextWindow) ?? positive(input.closed?.contextWindow),
  };
}
