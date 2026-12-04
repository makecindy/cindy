import { engineModuleEnabled, observationId, observeEngineEvent, observedMeasurement,
  observationError, currentEngineObservationContext, withEngineObservationContext } from '@cindy/maker-core/observability';
import { observeRequestStructure } from '@cindy/maker-core/request-observation';
import { AsyncLocalStorage } from 'node:async_hooks';

const entry = new AsyncLocalStorage<{ selection: 'default' | 'explicit'; requestedReasoning?: string }>();
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export function withUtilityObservationSelection<T>(selection: 'default' | 'explicit', requestedReasoning: string | undefined, task: () => T): T {
  return engineModuleEnabled('engine.utility') ? entry.run({ selection, requestedReasoning }, task) : task();
}

/** One native HTTP plan, including parameter/budget fallbacks; never influences that plan. */
export function createUtilityRequestObservation() {
  if (!engineModuleEnabled('engine.utility')) return undefined;
  const parent = currentEngineObservationContext();
  const operationId = parent.operationId ?? observationId();
  const entrance = entry.getStore();
  let attemptId: string | undefined = parent.attemptId;
  let ordinal = 0;
  let started = 0;
  let firstBody = false;
  const identity = () => ({ ...parent, operationId, attemptId });
  return {
    dispatch<T>(wire: string, requestedReasoning: string, body: unknown, task: () => Promise<T>): Promise<T> {
      const parentAttemptId = attemptId;
      attemptId = observationId();
      ordinal++;
      started = performance.now();
      firstBody = false;
      observeEngineEvent('utility.attempt', 'D06', 'utility.http-plan',
        { layer: 'host', retryChainId: operationId, parentAttemptId: parentAttemptId ?? null, wire,
          retryCause: ordinal === 1 ? 'initial' : 'existing-plan-fallback', physicalRequests: 'separate-transport-events' },
        [observedMeasurement('attemptOrdinal', ordinal, 'count')], identity());
      observeRequestStructure(body, { ...identity(), source: 'utility.final-body', wire, requestedReasoning,
        selection: entrance?.selection ?? 'unknown' });
      observeEngineEvent('utility.selection', 'D10', 'utility.http-plan', {
        selection: entrance?.selection ?? 'unknown', requestedReasoningPresent: entrance?.requestedReasoning !== undefined,
        requestedReasoning: ['off','none','minimal','low','medium','high','xhigh','max'].includes(entrance?.requestedReasoning ?? '') ? entrance!.requestedReasoning! : 'unknown',
        planReasoning: requestedReasoning,
      }, [], identity());
      return withEngineObservationContext(identity(), task);
    },
    body(boundary: 'stream-text' | 'buffered-body-complete'): void {
      if (!ordinal || firstBody) return;
      firstBody = true;
      observeEngineEvent('utility.first-body', 'D10', 'utility.http-plan', { boundary },
        [observedMeasurement('firstBody', performance.now() - started, 'ms')], identity());
    },
    usage(parsed: unknown): void {
      if (!ordinal) return;
      const data = object(parsed);
      const usage = object(data?.usage ?? object(data?.response)?.usage);
      const details = object(usage?.output_tokens_details ?? usage?.completion_tokens_details);
      const inputDetails = object(usage?.input_tokens_details ?? usage?.prompt_tokens_details);
      observeEngineEvent('utility.usage', 'D10', 'utility.http-plan',
        { systemCacheHit: 'unknown', completeness: usage ? 'provider-fields-only' : 'unavailable' },
        [observedMeasurement('inputTokens', usage?.input_tokens ?? usage?.prompt_tokens, 'count'),
          observedMeasurement('outputTokens', usage?.output_tokens ?? usage?.completion_tokens, 'count'),
          observedMeasurement('reasoningTokens', details?.reasoning_tokens, 'count'),
          observedMeasurement('cacheReadTokens', usage?.cache_read_input_tokens ?? inputDetails?.cached_tokens, 'count'),
          observedMeasurement('cacheWriteTokens', usage?.cache_creation_input_tokens, 'count')], identity());
    },
    end(error?: unknown): void {
      if (!ordinal) return;
      observeEngineEvent('utility.terminal', 'D06', 'utility.http-plan',
        { layer: 'host', outcome: error === undefined ? 'completed' : 'failed',
          ...(error === undefined ? {} : observationError(error)) }, [], identity());
    },
  };
}
