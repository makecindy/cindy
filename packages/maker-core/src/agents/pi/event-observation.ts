import { engineObservationEnabled, engineModuleEnabled, observationId, observationError, observationFingerprint, observeEngineEvent,
  observedMeasurement, withEngineObservationContext, type EngineObservationContext } from '../../observability.js';

type State = { id: string; operationId: string; sequence: number; counts: Map<string, number>; first: number;
  requestStarted?: number; firstText: boolean; attemptId?: string; previousAttemptId?: string;
  tools: Map<string, { started: number; signature: string }> };
const states = new WeakMap<object, State>();
const owners = new WeakMap<object, { identity: EngineObservationContext; runtimeId: string }>();
export function bindPiObservationOwner(owner: object, identity: EngineObservationContext, runtimeId: string): void {
  owners.set(owner, { identity, runtimeId });
}
function observationIdentity(owner: object, state?: State): EngineObservationContext {
  const bound = owners.get(owner)?.identity;
  return { ...bound, operationId: bound?.operationId ?? state?.operationId,
    attemptId: state?.attemptId ?? bound?.attemptId,
    parentSpanId: state?.attemptId
      ? state.previousAttemptId ?? bound?.attemptId
      : bound?.parentSpanId };
}
const deltaTypes = new Set(['text_delta','thinking_delta','toolcall_start','toolcall_delta','text_start','text_end',
  'thinking_start','thinking_end','toolcall_end','done','error','start']);

/** Native message_update accounting, not translated AgentEvent/ingress delta estimates. */
export function observePiEvent(owner: object, event: Record<string, unknown>, settlementId: string): void {
  const bound = owners.get(owner)?.identity;
  if (!engineModuleEnabled('engine.pi', bound)) return;
  try {
    const message = event.message as { role?: string; usage?: Record<string, unknown> } | undefined;
    const delta = event.assistantMessageEvent as { type?: string; toolCall?: { id?: unknown } } | undefined;
    let state = states.get(owner);
    if (!state) {
      state = { id: observationId(), operationId: settlementId, sequence: 0, counts: new Map(), first: 0, firstText: false, tools: new Map() };
      states.set(owner, state);
    }
    const identity = (): EngineObservationContext => observationIdentity(owner, state);
    const flush = () => {
      for (const [type, count] of state!.counts) observeEngineEvent('pi.message-update.batch', 'D07', 'pi.translator',
        { runtimeId: owners.get(owner)?.runtimeId ?? state!.id, nativeEventType: type, firstSequence: state!.first, lastSequence: state!.sequence,
          progressSource: 'native-message-update' }, [observedMeasurement('messageUpdateCount', count, 'count')], identity());
      state!.counts.clear();
    };
    if (state.operationId !== settlementId) {
      flush();
      state.operationId = settlementId;
      state.attemptId = state.previousAttemptId = undefined;
      state.tools.clear();
    }
    if (event.type === 'message_start' && message?.role === 'assistant') {
      flush();
      state.previousAttemptId = state.attemptId;
      state.attemptId = observationId();
      state.requestStarted = performance.now();
      state.firstText = false;
      observeEngineEvent('pi.response.start', 'D06', 'pi.translator',
        { layer: 'sdk', boundary: 'assistant-message', physicalRequests: 'unknown' }, [], identity());
    }
    // The complete native request exists before tool_execution_start. Do not use
    // execution duration as request-to-host-result latency or inspect tool arguments.
    if (event.type === 'message_update' && delta?.type === 'toolcall_end' && engineObservationEnabled('tool.request', bound)) {
      const callId = delta.toolCall?.id;
      if (typeof callId === 'string' && callId.length > 0 && callId.length <= 256)
        observeEngineEvent('tool.request', 'D12', 'pi.translator',
          { callId, boundary: 'native-tool-request-to-host-result' }, [], identity());
    }
    if (event.type === 'message_update' && (engineObservationEnabled('pi.message-update.batch', bound) || engineObservationEnabled('pi.first-body', bound))) {
      const type = typeof delta?.type === 'string' && deltaTypes.has(delta.type) ? delta.type : 'unknown';
      if (engineObservationEnabled('pi.message-update.batch', bound)) {
        if (!state.counts.size) state.first = state.sequence + 1;
        state.sequence++;
        state.counts.set(type, (state.counts.get(type) ?? 0) + 1);
      }
      if (type === 'text_delta' && !state.firstText && engineObservationEnabled('pi.first-body', bound)) {
        state.firstText = true;
        observeEngineEvent('pi.first-body', 'D10', 'pi.translator', { boundary: 'native-text-delta' },
          [observedMeasurement('firstBody', state.requestStarted === undefined ? null : performance.now() - state.requestStarted, 'ms')], identity());
      }
      if (state.sequence % 128 === 0) flush();
    }
    if (event.type === 'tool_execution_start' && engineObservationEnabled('tool.start', bound)) {
      const callId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
      if (callId && state.tools.size < 512) {
        const signature = withEngineObservationContext(identity(), () => observationFingerprint(JSON.stringify([event.toolName, event.args])));
        state.tools.set(callId, { started: performance.now(), signature });
        observeEngineEvent('tool.start', 'D12', 'pi.translator',
          { callId, signature, inputVersion: 'unknown', executionMode: 'native-tool' }, [], identity());
      } else observeEngineEvent('tool.observation-unavailable', 'D12', 'pi.translator',
        { reason: callId ? 'bounded-call-map-full' : 'missing-call-id' }, [], identity());
    }
    if (typeof event.type === 'string' && ['message_end','agent_end','agent_settled','auto_retry_start','auto_retry_end'].includes(event.type)) flush();
    if (event.type === 'message_end' && message?.role === 'assistant' && engineObservationEnabled('pi.usage', bound)) {
      const usage = message.usage;
      observeEngineEvent('pi.usage', 'D10', 'pi.translator',
        { systemCacheHit: 'unknown', usageSource: 'native-message', productTerminal: false },
        ['input','output','reasoning','cacheRead','cacheWrite'].map(key => observedMeasurement(`${key}Tokens`, usage?.[key], 'count', 'provider-did-not-return-field')), identity());
    }
    if (event.type === 'auto_retry_start' || event.type === 'auto_retry_end') {
      const raw = typeof event.errorMessage === 'string' ? event.errorMessage : '';
      const match = /\b(400|401|403|409|413|429|5\d\d)\b/.exec(raw);
      observeEngineEvent(`pi.${event.type}`, 'D06', 'pi.translator',
        { layer: 'sdk', retryChainId: state.operationId, ...observationError({ status: match ? Number(match[1]) : undefined, message: raw }),
          physicalRequests: 'unknown' },
        [observedMeasurement('attemptOrdinal', event.attempt, 'count'), observedMeasurement('plannedBackoff', event.delayMs, 'ms')], identity());
    }
    if (event.type === 'agent_settled') observeEngineEvent('pi.usage-settled', 'D07', 'pi.translator',
      { boundary: 'native-agent-settled', productTerminal: 'separate-host-boundary' }, [], identity());
  } catch { /* No native fields are changed or suppressed. */ }
}

/** Called after the existing production conversion, avoiding a duplicate serialization of large results. */
export function observePiToolResult(owner: object, callId: string, text: string, isError: boolean): void {
  if (!engineObservationEnabled('tool.result', owners.get(owner)?.identity)) return;
  const state = states.get(owner);
  const call = state?.tools.get(callId);
  state?.tools.delete(callId);
  observeEngineEvent('tool.result', 'D12', 'pi.translator',
    { callId, signature: call?.signature ?? null, outcome: isError ? 'failed' : 'completed',
      byteBoundary: 'converted-result-text-not-wire-body' },
    [observedMeasurement('resultTextBytes', Buffer.byteLength(text), 'bytes'),
      observedMeasurement('duration', call ? performance.now() - call.started : null, 'ms')],
    observationIdentity(owner, state));
}
