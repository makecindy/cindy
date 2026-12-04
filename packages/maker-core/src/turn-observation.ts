import type { NativeTurnObservation } from './agents/base-agent.js';
import { engineObservationEnabled, observeEngineEvent, observationFingerprint, observedMeasurement,
  type EngineObservationContext } from './observability.js';

export function collectNativeTurn(original: NativeTurnObservation | undefined, owner: EngineObservationContext): NativeTurnObservation | undefined {
  if (!engineObservationEnabled()) return original;
  return {
    onUnavailable(reason) {
      observeEngineEvent('turn.native-unavailable', 'D06', 'session.native-receipt', { reason }, [], owner);
      original?.onUnavailable?.(reason);
    },
    onAccepted(identity, options) {
      const accepted = original?.onAccepted(identity, options);
      const started = performance.now();
      const tools = new Set<string>();
      let toolCoverage = identity.coveragePhase === 'terminal-only' ? 'terminal-only' : 'complete-native-observer';
      let closed = false;
      const native = { engine: identity.engine, nativeThreadFingerprint: observationFingerprint(identity.threadId),
        nativeTurnFingerprint: observationFingerprint(identity.turnId), coveragePhase: identity.coveragePhase ?? 'native-turn' };
      observeEngineEvent('turn.native-accepted', 'D06', 'session.native-receipt', native, [], owner);
      return {
        onEvent(event) {
          if (!closed && toolCoverage === 'complete-native-observer' && event.type === 'tool_use') {
            const data = event.data as { toolUseId?: unknown; runtimeActivity?: unknown } | undefined;
            if (data?.runtimeActivity !== 'snapshot') {
              if (typeof data?.toolUseId !== 'string' || !data.toolUseId) toolCoverage = 'identity-unavailable';
              else if (tools.size >= 4096 && !tools.has(data.toolUseId)) toolCoverage = 'bounded-overflow';
              else tools.add(data.toolUseId);
            }
          }
          if (event.type === 'status' || event.type === 'done') {
            const snapshot = (event.data as { requestUsage?: { epoch?: unknown; models?: Array<Record<string, unknown>> } })?.requestUsage;
            if (Array.isArray(snapshot?.models)) for (const usage of snapshot.models.slice(0, 128)) {
              observeEngineEvent('turn.native-usage', 'D10', 'session.native-receipt', { ...native, systemCacheHit: 'unknown',
                boundary: 'runtime-cumulative-provider-receipt-not-request-delta',
                epochFingerprint: typeof snapshot.epoch === 'string' ? observationFingerprint(snapshot.epoch) : null,
                modelFingerprint: typeof usage.model === 'string' ? observationFingerprint(usage.model) : null },
                ['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','cacheCreateTokens'].map(key => observedMeasurement(key, usage[key], 'count')), owner);
            }
          }
          accepted?.onEvent(event);
        },
        onClosed() {
          if (!closed) {
            closed = true;
            const duration = performance.now() - started;
            observeEngineEvent('turn.native-closed', 'D07', 'session.native-receipt', {
              ...native, durationBoundary: 'native-observer-accepted-to-closed',
              toolCountBoundary: 'observed-unique-tool-use-id',
              toolCountCoverage: toolCoverage,
            }, [observedMeasurement('duration', Number.isFinite(duration) && duration >= 0 ? duration : null, 'ms', 'clock-invalid'),
              observedMeasurement('toolCount', toolCoverage === 'complete-native-observer' ? tools.size : null, 'count',
                toolCoverage === 'terminal-only' ? 'terminal-only-coverage' : toolCoverage === 'bounded-overflow' ? 'bounded-tool-map-full' : 'tool-identity-unavailable')], owner);
            tools.clear();
          }
          accepted?.onClosed();
        },
      };
    },
  };
}
