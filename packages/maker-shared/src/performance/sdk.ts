import { validatePerformanceObservation, type PerformanceMeasurement, type ObservationStatus, type ObservationUnit, type PerformanceObservation, type PerformanceObservationSink } from '../performanceObservation.js';
import { collectionEnabled } from './config.js';
import type { CollectionDiagnosticReason, CollectionTicket, EffectiveCollectionPolicy, PerformancePointDefinition } from './types.js';
import type { PerformanceEventName, PerformanceEventMap } from './generated/event-types.js';
export * from './types.js';
export * from './config.js';
export type { PerformanceEventName, PerformanceEventMap } from './generated/event-types.js';
export type TypedPerformanceObservation<Name extends PerformanceEventName> = Omit<PerformanceObservation, 'eventName' | 'capability' | 'measurements' | 'attributes'> & {
  eventName: Name; capability: PerformanceEventMap[Name]['capability'];
  measurements: PerformanceEventMap[Name]['measurements']; attributes?: PerformanceEventMap[Name]['attributes'];
};

/** Hosts retain their existing missing-status semantics while sharing value validation. */
export function collectionMeasurement(name: string, value: number | null | undefined, unit: ObservationUnit, options: {
  status?: ObservationStatus; missingStatus?: ObservationStatus; invalidStatus?: ObservationStatus;
  missingReason?: string; intervalMs?: number;
} = {}): PerformanceMeasurement {
  const valid = typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const status = options.status ?? (valid ? 'collected' : value == null ? options.missingStatus ?? 'unsupported' : options.invalidStatus ?? 'invalid');
  const collected = valid && (status === 'collected' || status === 'estimated');
  const effective = !valid && (status === 'collected' || status === 'estimated') ? 'invalid' : status;
  return { name, value: collected ? value : null, unit, status: effective,
    ...(!collected ? { missingReason: options.missingReason ?? (value == null ? 'api-unavailable' : 'invalid-measurement') } : {}),
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }) };
}

export function pointNames(point: PerformancePointDefinition): string[] {
  if (point.names) return [...point.names];
  let names = [point.family?.template ?? ''];
  for (const [key, values] of Object.entries(point.family?.values ?? {})) {
    names = names.flatMap(name => values.map(value => name.replaceAll(`{${key}}`, value)));
    if (names.length > 512) throw new Error('catalog family exceeds512 names');
  }
  return names;
}
export function findPerformancePoint(catalog: readonly PerformancePointDefinition[], name: string): PerformancePointDefinition | undefined {
  return catalog.find(point => pointNames(point).includes(name));
}
/** Separate from the forward-compatible structural collection-v1 reader. */
export function validateLiveObservation(event: PerformanceObservation, point: PerformancePointDefinition): string[] {
  const errors = validatePerformanceObservation(event);
  if (!pointNames(point).includes(event.eventName)) errors.push('eventName');
  if (event.capability !== point.capability) errors.push('capability');
  for (const measurement of event.measurements ?? []) {
    const field = point.measurements[measurement.name];
    if (!field) errors.push('measurement:unknown');
    else {
      if (measurement.unit !== field.unit) errors.push('measurement:unit');
      if (measurement.value === null && !field.nullable) errors.push('measurement:null');
    }
  }
  for (const [name, field] of Object.entries(point.measurements))
    if (field.required && !event.measurements.some(m => m.name === name)) errors.push('measurement:required');
  for (const [name, value] of Object.entries(event.attributes ?? {})) {
    const field = point.attributes[name];
    if (!field) errors.push('attribute:unknown');
    else if (value === null ? !field.nullable : typeof value !== field.type ||
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (typeof value === 'string' && value.length > (field.maxLength ?? 256)) ||
      (field.values && !field.values.includes(value))) errors.push('attribute:type');
    if (field && value !== null) {
      if (field.privacy === 'hashed' && (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value))) errors.push('attribute:hash');
      if (field.privacy === 'enum' && (!field.values?.length || !field.values.includes(value))) errors.push('attribute:enum');
      if (field.privacy === 'count' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) errors.push('attribute:count');
    }
  }
  for (const [name, field] of Object.entries(point.attributes))
    if (field.required && !(name in (event.attributes ?? {}))) errors.push('attribute:required');
  return errors;
}

/** Host owns identities/clocks/async context. Counters contain no rejected values. */
export function createPerformanceSdk(options: {
  catalog: readonly PerformancePointDefinition[];
  policy: EffectiveCollectionPolicy | (() => EffectiveCollectionPolicy);
  sink: PerformanceObservationSink;
  /** Only legacy/custom fixture boundaries may opt in; known invalid events still fail. */
  unknown?: 'reject' | 'compatibility';
}) {
  const counters: Partial<Record<CollectionDiagnosticReason, number>> = {};
  // Bounded, catalog-owned identifiers only. Never retain rejected payloads or
  // unknown field names (structural validation errors may contain those names).
  const rejections = new Map<string, { eventName: string; reason: string; count: number }>();
  let rejectionOverflow = 0;
  const reject = (name: string, point: PerformancePointDefinition | undefined, errors: string[]) => {
    if (!point) return;
    const fixed = new Set(['eventName','capability','schemaVersion','source','processInstanceId','processRole','clockDomain','monotonicMs','wallClockAnchor','wallClockAnchor.uncertaintyMs','sequence','runId','scenarioId','operationId','attemptId','traceId','spanId','parentSpanId','platform','route','buildId','sequenceScope','quality.dropped','quality.tier','quality.status','quality.missingReason','attributes','measurements','measurement.name','measurement:unknown','measurement:unit','measurement:null','measurement:required','attribute:unknown','attribute:type','attribute:hash','attribute:enum','attribute:count','attribute:required','validation-exception']);
    for (const reason of new Set(errors.map(error => fixed.has(error) ? error : 'field-validation'))) {
      const key = `${name}:${reason}`, previous = rejections.get(key);
      if (previous) previous.count = Math.min(Number.MAX_SAFE_INTEGER, previous.count + 1);
      else if (rejections.size < 64) rejections.set(key, { eventName: name, reason, count: 1 });
      else rejectionOverflow = Math.min(Number.MAX_SAFE_INTEGER, rejectionOverflow + 1);
    }
  };
  const count = (reason: CollectionDiagnosticReason) => { counters[reason] = Math.min(Number.MAX_SAFE_INTEGER, (counters[reason] ?? 0) + 1); };
  const catalog = new Map(options.catalog.flatMap(point => pointNames(point).map(name => [name, point] as const)));
  const readPolicy = (): EffectiveCollectionPolicy => {
    try {
      const input = typeof options.policy === 'function' ? options.policy() : options.policy;
      return Object.freeze({ ...input, capabilities: Object.freeze({ ...input.capabilities }), modules: Object.freeze({ ...input.modules }) });
    } catch {
      count('policy-error');
      return Object.freeze({ schemaVersion: 'collection-policy-v1', enabled: false, absoluteOff: false, capabilities: {}, modules: {}, invalidOverrides: 1 });
    }
  };
  const captureWithPolicy = (eventName: string, policy: EffectiveCollectionPolicy): CollectionTicket => {
    const point = catalog.get(eventName);
    const enabled = policy.enabled && (!point || collectionEnabled(policy, point));
    return { enabled, policy, emit(factory) {
      if (!enabled) { count('disabled'); return 'disabled'; }
      if (!point) {
        count('unknown-point');
        if (options.unknown !== 'compatibility') return 'invalid';
      }
      if (point?.lifecycle.removed) { count('retired-point'); return 'invalid'; }
      let event: PerformanceObservation;
      try { event = factory(); } catch { count('factory-error'); return 'failed'; }
      try {
        const errors = point ? validateLiveObservation(event, point) : validatePerformanceObservation(event);
        if (event.eventName !== eventName) errors.push('eventName');
        if (errors.length) {
          count('invalid-event'); reject(eventName, point, errors); return 'invalid';
        }
      } catch { count('invalid-event'); reject(eventName, point, ['validation-exception']); return 'invalid'; }
      try { options.sink(event); return 'emitted'; } catch { count('sink-error'); return 'failed'; }
    } };
  };
  const capture = (eventName: string) => captureWithPolicy(eventName, readPolicy());
  return {
    capture,
    emit(eventName: string, factory: () => PerformanceObservation) { return capture(eventName).emit(factory); },
    emitTyped<Name extends PerformanceEventName>(eventName: Name, factory: () => TypedPerformanceObservation<NoInfer<Name>>) { return capture(eventName).emit(factory); },
    diagnostics() { return { ...counters }; },
    rejectionDiagnostics() { return { entries: [...rejections.values()].map(entry => ({ ...entry })), overflow: rejectionOverflow }; },
    /** Both phases share a frozen policy and owner supplied by the host. */
    span<Context>(spec: {
      startName: string; endName: string; now(): number; context(): Context;
      start(context: Context): PerformanceObservation;
      end(context: Context, terminal: 'success' | 'error' | 'cancel', durationMs: number | null, missingReason?: 'clock-error'): PerformanceObservation;
    }) {
      const start = capture(spec.startName);
      const end = captureWithPolicy(spec.endName, start.policy);
      let finished = false;
      if (!start.enabled || !end.enabled) return { enabled: false, finish: () => false };
      let context: Context, at: number | null = null;
      try { context = spec.context(); }
      catch { count('factory-error'); return { enabled: false, finish: () => false }; }
      try { at = spec.now(); if (!Number.isFinite(at) || at < 0) throw new Error('clock'); }
      catch { at = null; count('clock-error'); }
      const started = start.emit(() => spec.start(context)) === 'emitted';
      return { enabled: started, finish(terminal: 'success' | 'error' | 'cancel' = 'success') {
        if (finished || !started) return false;
        finished = true;
        let duration: number | null = null;
        try { const until = spec.now(); if (at === null || !Number.isFinite(until) || until < at) throw new Error('clock'); duration = until - at; }
        catch { count('clock-error'); }
        const result = end.emit(() => spec.end(context, terminal, duration, duration === null ? 'clock-error' : undefined));
        return result === 'emitted';
      } };
    },
  };
}
