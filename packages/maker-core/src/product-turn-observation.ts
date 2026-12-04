import type { AgentEvent } from './types/events.js';
import { currentEngineObservationContext, engineObservationEnabled, observeEngineEvent, observedMeasurement,
  type EngineObservationContext } from './observability.js';

/** Process-local evidence only. Neither timestamps nor provenance are restored from JSON. */
export const LOCAL_PRODUCT_QUEUE = Symbol('cindy.product-queue-origin');
export interface ProductQueueOrigin { readonly ownerSessionId: string; readonly enqueuedAt: number }
const queued = new WeakMap<object, ProductQueueOrigin>();
const queueProofs = new WeakSet<object>();
export function noteProductQueueEnqueue(item: object, ownerSessionId: string): void {
  if (!engineObservationEnabled('turn.product-summary') || queued.has(item)) return;
  const proof = Object.freeze({ ownerSessionId, enqueuedAt: performance.now() });
  queueProofs.add(proof); queued.set(item, proof);
}
export function productQueueOrigin(item: object): ProductQueueOrigin | undefined { return queued.get(item); }

type Execution = 'executed' | 'not-executed';
const executionEvents = new WeakMap<AgentEvent, Execution>();
/** Called only at an engine's actual execution/decline boundary, never model tool intent. */
export function markProductToolExecution<T extends AgentEvent>(event: T, execution: Execution): T {
  if (engineObservationEnabled('turn.product-summary')) executionEvents.set(event, execution);
  return event;
}
/** Preserve private evidence through an adapter's lossless metadata projection. */
export function copyProductToolExecution<T extends AgentEvent>(source: AgentEvent, target: T): T {
  const execution = executionEvents.get(source);
  if (execution) executionEvents.set(target, execution);
  return target;
}

type End = 'product-terminal' | 'cancelled-before-dispatch' | 'dispatch-failed' | 'dispatch-unconfirmed' | 'session-closed';
type Outcome = 'done' | 'error' | 'cancelled' | 'undispatched' | 'unknown';
type ToolState = 'unproven' | Execution;
const live = new Map<string, { record: (id: unknown, execution: Execution) => void; overflow: () => void }>();
const ownerKey = (owner: EngineObservationContext) => JSON.stringify([owner.runId, owner.scenarioId, owner.windowId, owner.operationId, owner.attemptId]);
/** SDK hooks carry their pre-hook owner snapshot; late hooks cannot attach to a new send. */
export function recordProductToolExecution(owner: EngineObservationContext | undefined, id: unknown, execution: Execution): void {
  if (owner) live.get(ownerKey(owner))?.record(id, execution);
}

export function noteProductToolOverflow(owner: EngineObservationContext | undefined): void {
  if (owner) live.get(ownerKey(owner))?.overflow();
}

export function createProductTurnObservation(ownerSessionId: string, engine: string, queue?: ProductQueueOrigin, executionObservable = true) {
  if (!engineObservationEnabled('turn.product-summary')) return undefined;
  const start = performance.now(), scope = { ...currentEngineObservationContext() };
  const enqueue = queue && queueProofs.has(queue) && queue.ownerSessionId === ownerSessionId
    && Number.isFinite(queue.enqueuedAt) && queue.enqueuedAt <= start ? queue.enqueuedAt : null;
  let owner: EngineObservationContext = scope, instance: string | null = null, generation: number | null = null;
  let closed = false, invalidId = false, overflow = false, registeredKey: string | undefined;
  const tools = new Map<string, ToolState>();
  const record = (id: unknown, state: ToolState) => {
    if (closed) return;
    if (typeof id !== 'string' || !id || id.length > 512) { invalidId = true; return; }
    if (!tools.has(id) && tools.size >= 4096) { overflow = true; return; }
    const previous = tools.get(id);
    if (previous === 'executed' || (previous === 'not-executed' && state === 'unproven')) return;
    tools.set(id, state);
  };
  const registration = { record, overflow: () => { overflow = true; } };
  return {
    scope,
    get closed() { return closed; },
    bind(identity: EngineObservationContext, sessionInstanceId: string, turnGeneration: number) {
      if (closed || registeredKey) return;
      owner = { ...identity }; instance = sessionInstanceId; generation = turnGeneration;
      registeredKey = ownerKey(owner);
      // Bounded even if a faulty session never closes; losing capacity yields unknown count.
      if (live.size < 1024 && !live.has(registeredKey)) live.set(registeredKey, registration); else overflow = true;
    },
    event(event: AgentEvent) {
      if (closed || event.turnScope === 'background' || event.hostProjection || event.runtimeRecovery) return;
      const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
      if (data.runtimeActivity === 'snapshot' || event.agentMeta?.parentUuid) return;
      if (event.type === 'tool_use') record(data.toolUseId, executionEvents.get(event) ?? 'unproven');
      else if (event.type === 'tool_result_full') {
        const proof = executionEvents.get(event);
        if (proof) record(data.toolUseId, proof);
        else if (!tools.has(typeof data.toolUseId === 'string' ? data.toolUseId : '')) record(data.toolUseId, 'unproven');
      }
    },
    finish(endBoundary: End, outcome: Outcome) {
      if (closed) return;
      closed = true;
      if (registeredKey && live.get(registeredKey) === registration) live.delete(registeredKey);
      const end = performance.now(), clockValid = Number.isFinite(start) && Number.isFinite(end) && end >= start;
      const coverage = overflow ? 'bounded-overflow' : invalidId ? 'identity-unavailable'
        : !executionObservable || endBoundary !== 'product-terminal' || [...tools.values()].includes('unproven') ? 'execution-unproven' : 'complete';
      const count = coverage === 'complete' ? [...tools.values()].filter(v => v === 'executed').length : null;
      observeEngineEvent('turn.product-summary', 'D07', 'session.product-turn', {
        definitionVersion: 'product-turn-v1', engine, ownerSessionId, sessionInstanceId: instance,
        turnGeneration: generation, durationBoundary: 'session-send-entry-to-product-terminal',
        queueDurationBoundary: 'host-queue-enqueue-to-product-terminal', endBoundary, outcome,
        toolCountCoverage: coverage, toolCountBoundary: 'actual-execution-unique-id',
      }, [observedMeasurement('duration', clockValid ? end - start : null, 'ms', 'clock-invalid'),
        observedMeasurement('enqueueToTerminalDuration', clockValid && enqueue !== null ? end - enqueue : null, 'ms', enqueue === null ? 'queue-origin-unavailable' : 'clock-invalid'),
        observedMeasurement('startMonotonicMs', Number.isFinite(start) ? start : null, 'ms', 'clock-invalid'),
        observedMeasurement('endMonotonicMs', Number.isFinite(end) ? end : null, 'ms', 'clock-invalid'),
        observedMeasurement('enqueueMonotonicMs', enqueue, 'ms', 'queue-origin-unavailable'),
        observedMeasurement('toolCount', count, 'count', coverage === 'bounded-overflow' ? 'bounded-tool-map-full'
          : coverage === 'identity-unavailable' ? 'tool-identity-unavailable' : 'tool-execution-unproven')], owner);
      tools.clear();
    },
  };
}
export type ProductTurnObservation = NonNullable<ReturnType<typeof createProductTurnObservation>>;
