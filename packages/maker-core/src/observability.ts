import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type { ChildProcess } from 'node:child_process';
import {
  PERFORMANCE_OBSERVATION_SCHEMA_VERSION,
  type PerformanceObservation, type PerformanceObservationSink, type PerformanceMeasurement,
} from '@cindy/maker-shared/performance-observation';
import { createPerformanceSdk, resolveCollectionPolicy, collectionEnabled, collectionMeasurement, pointNames,
  type CollectionOverrides, type EffectiveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { performanceCatalog } from '@cindy/maker-shared/performance-catalog';

/** Host installs the sink; core never opens files or imports Electron. */
export interface EngineObservationOptions {
  sink: PerformanceObservationSink;
  processInstanceId: string;
  processRole?: string;
  buildId?: string;
  runId?: string;
  scenarioId?: string;
  windowId?: string;
  tier?: PerformanceObservation['quality']['tier'];
  fingerprint?: (value: string | Uint8Array) => string;
  /** Run-scoped random observation salt, never a credential or persisted in events. */
  fingerprintKey?: Uint8Array;
  fingerprintDomain?: string;
  collection?: CollectionOverrides;
  /** Already-resolved trusted host policy; scope switching does not mutate this snapshot. */
  policy?: EffectiveCollectionPolicy;
  /** Host may inject a bounded environment snapshot; default reads the existing process environment. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Explicit extension boundary for existing fixture/custom test spans; never enabled in production. */
  allowUnregisteredFixture?: boolean;
  /** Host-owned bounded/single-flight OS sampler; no shell process per spawn. */
  resolveProcessBirth?: (pid: number) => Promise<{ pid: number; processCreationUnixMs: number; observedAtUnixMs: number } | null>;
}
const ENGINE_SCOPE = Symbol('cindy.collection-policy-snapshot');
type EngineScope = { options: EngineObservationOptions; policy: EffectiveCollectionPolicy;
  sdk: ReturnType<typeof createPerformanceSdk>; modules: ReadonlyMap<string, boolean> };
export interface EngineCollectionContext { runId: string | null; scenarioId: string | null; windowId: string | null }
export type EngineObservationContext = Pick<PerformanceObservation,
  'operationId' | 'attemptId' | 'spanId' | 'parentSpanId' | 'route'> & Partial<EngineCollectionContext> & { [ENGINE_SCOPE]?: EngineScope };
export const LOCAL_COLLECTION_CONTEXT = Symbol('cindy.local-collection-context');
let options: EngineObservationOptions | undefined;
let activeScope: EngineScope | undefined;
const points = new Map(performanceCatalog.flatMap(point => pointNames(point).map(name => [name, point] as const)));
const totals = { emitted: 0, disabled: 0, invalid: 0, failed: 0, earlyDisabled: 0 };
const writes = { emitted: 0, failed: 0 };
function createScope(next: EngineObservationOptions): EngineScope {
  const environment = next.environment ?? process.env;
  const resolved = next.policy ?? resolveCollectionPolicy({ defaultEnabled: true, host: next.collection, environment });
  const policy = Object.freeze({ ...resolved, capabilities: Object.freeze({ ...resolved.capabilities }), modules: Object.freeze({ ...resolved.modules }),
    ...(environment.CINDY_PERFORMANCE_COLLECTION === '0' ? { enabled: false, absoluteOff: true } : {}) });
  const sdk = createPerformanceSdk({ catalog: performanceCatalog, policy, sink: event => {
    try { next.sink(event); writes.emitted = Math.min(Number.MAX_SAFE_INTEGER, writes.emitted + 1); }
    catch (error) { writes.failed = Math.min(Number.MAX_SAFE_INTEGER, writes.failed + 1); throw error; }
  },
    unknown: next.tier === 'fixture' && next.allowUnregisteredFixture === true ? 'compatibility' : 'reject' });
  const modules = new Map<string, boolean>();
  for (const point of performanceCatalog) modules.set(point.module, (modules.get(point.module) ?? false) || collectionEnabled(policy, point));
  return { options: next, policy, sdk, modules };
}
function scopeOf(identity?: EngineObservationContext): EngineScope | undefined { return identity?.[ENGINE_SCOPE] ?? context.getStore()?.[ENGINE_SCOPE] ?? activeScope; }
export function engineProcessBirthResolver(identity: EngineObservationContext) {
  return scopeOf(identity)?.options.resolveProcessBirth;
}
export function engineObservationDiagnostics() { return { policy: activeScope?.policy ?? null,
  reasons: activeScope?.sdk.diagnostics() ?? {}, totals: { ...totals }, totalsScope: 'direct-event-wrapper' as const,
  rejections: activeScope?.sdk.rejectionDiagnostics() ?? { entries: [], overflow: 0 },
  writes: { ...writes }, writesScope: 'all-events-and-spans-process-cumulative' as const, missingIsNotDisabled: true }; }
let collectionContext: EngineCollectionContext = { runId: null, scenarioId: null, windowId: null };
let sequence = 0;
let stopHttpDiagnostics: (() => void) | undefined;
let retainedTransportScopes = 0;
let pendingPhysicalRequests = 0;
function reconcileHttpDiagnostics(): void {
  const needed = activeScope?.policy.enabled || retainedTransportScopes > 0 || pendingPhysicalRequests > 0;
  if (needed && !stopHttpDiagnostics) stopHttpDiagnostics = installHttpDiagnostics();
  if (!needed && stopHttpDiagnostics) { stopHttpDiagnostics(); stopHttpDiagnostics = undefined; }
}
/** A started request retains its frozen policy through terminal/SDK retries during a host config switch. */
export function retainEngineTransportObservation(identity: EngineObservationContext): () => void {
  if (!engineObservationEnabled('http.physical.start', identity)) return () => {};
  retainedTransportScopes++;
  reconcileHttpDiagnostics();
  let released = false;
  return () => { if (released) return; released = true; retainedTransportScopes--; reconcileHttpDiagnostics(); };
}
const anchor = { unixMs: Date.now(), monotonicMs: performance.now(), uncertaintyMs: null };
const context = new AsyncLocalStorage<EngineObservationContext>();
const fingerprintKey = randomBytes(32);
const activeTurns = new Map<string, Map<string, EngineObservationContext>>();
// Saturation must stay unknown: silently forgetting the 17th owner can create a false unique match.
// Saturated empty entries remain until observation stops, bounded by the same 512-session cap.
const ambiguousSessions = new Set<string>();
/** Exact host dispatch identity; overlapping incarnations stay ambiguous. */
export function setEngineTurnOwner(sessionId: string, owner: EngineObservationContext): void {
  if (!scopeOf(owner)?.policy.enabled || !owner.operationId) return;
  if (!activeTurns.has(sessionId) && activeTurns.size >= 512) return;
  let turns = activeTurns.get(sessionId);
  if (!turns) { turns = new Map(); activeTurns.set(sessionId, turns); }
  if (turns.has(owner.operationId) || turns.size < 16) turns.set(owner.operationId, resolveEngineObservationContext(owner));
  else ambiguousSessions.add(sessionId);
}
export function clearEngineTurnOwner(sessionId: string, operationId: string): void {
  const turns = activeTurns.get(sessionId);
  turns?.delete(operationId);
  if (!turns?.size && !ambiguousSessions.has(sessionId)) activeTurns.delete(sessionId);
}
export function captureEngineTurnOwner(sessionId: string, operationId?: string): EngineObservationContext | undefined {
  const turns = activeTurns.get(sessionId);
  if (operationId) { const owner = turns?.get(operationId); return owner ? { ...owner } : undefined; }
  return !ambiguousSessions.has(sessionId) && turns?.size === 1 ? { ...turns.values().next().value } : undefined;
}
// A terminal retires its active owner before listener delivery. Keep that exact
// snapshot only for the lifetime of the actual redacted listener event; no
// enumerable field, fallback to current scene, or retained completed-turn map.
const eventOwners = new WeakMap<object, EngineObservationContext>();
export function bindEngineEventObservationOwner(event: object, owner: EngineObservationContext | undefined): void {
  if (owner?.operationId && scopeOf(owner)?.policy.enabled) eventOwners.set(event, { ...owner });
}
export function captureEngineEventObservationOwner(event: object): EngineObservationContext | undefined {
  const owner = eventOwners.get(event); return owner ? { ...owner } : undefined;
}
export function clearEngineInstanceOwners(sessionId: string, instanceId: string): void {
  for (const operationId of activeTurns.get(sessionId)?.keys() ?? []) {
    if (operationId.startsWith(`${instanceId}:`)) clearEngineTurnOwner(sessionId, operationId);
  }
}
export { observeFileRead, observeSyncSpawn, observePromptSource } from './work-observation.js';

export function configureEngineObservation(next: EngineObservationOptions | undefined): () => void {
  const previous = options;
  const previousContext = collectionContext;
  const previousScope = activeScope;
  options = next;
  activeScope = next ? createScope(next) : undefined;
  collectionContext = { runId: next?.runId ?? null, scenarioId: next?.scenarioId ?? null, windowId: next?.windowId ?? null };
  reconcileHttpDiagnostics();
  if (!next) { activeTurns.clear(); ambiguousSessions.clear(); }
  return () => {
    if (options !== next) return;
    options = previous;
    activeScope = previousScope;
    collectionContext = previousContext;
    reconcileHttpDiagnostics();
    if (!previous) { activeTurns.clear(); ambiguousSessions.clear(); }
  };
}
export function engineObservationEnabled(eventName?: string, identity?: EngineObservationContext): boolean {
  const scope = scopeOf(identity);
  const point = eventName ? points.get(eventName) : undefined;
  const enabled = !!scope?.policy.enabled && (!point || collectionEnabled(scope.policy, point));
  if (!enabled && scope) totals.earlyDisabled = Math.min(Number.MAX_SAFE_INTEGER, totals.earlyDisabled + 1);
  return enabled;
}
export function engineModuleEnabled(module: string, identity?: EngineObservationContext): boolean {
  const scope = scopeOf(identity);
  const enabled = !!scope?.policy.enabled && scope.modules.get(module) === true;
  if (!enabled && scope) totals.earlyDisabled = Math.min(Number.MAX_SAFE_INTEGER, totals.earlyDisabled + 1);
  return enabled;
}
/** Trusted host scene switch. Replaces defaults only; never mutates an in-flight snapshot. */
export function updateEngineCollectionContext(next: Partial<EngineCollectionContext>): boolean {
  for (const value of [next.runId,next.scenarioId,next.windowId])
    if (value != null && (typeof value !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(value))) return false;
  collectionContext = { runId: next.runId ?? null, scenarioId: next.scenarioId ?? null, windowId: next.windowId ?? null };
  return true;
}
/** Explicit nulls pin unknown context so a later scene cannot retroactively claim this operation. */
export function captureEngineCollectionContext(): EngineCollectionContext {
  const local = context.getStore();
  return { runId: local?.runId === undefined ? collectionContext.runId : local.runId,
    scenarioId: local?.scenarioId === undefined ? collectionContext.scenarioId : local.scenarioId,
    windowId: local?.windowId === undefined ? collectionContext.windowId : local.windowId };
}
function resolveEngineObservationContext(value: EngineObservationContext = {}): EngineObservationContext {
  const identity: EngineObservationContext = { ...captureEngineCollectionContext(), [ENGINE_SCOPE]: scopeOf(value), ...context.getStore() };
  for (const key of ['operationId','attemptId','spanId','parentSpanId','route'] as const) {
    if (value[key] !== undefined) identity[key] = value[key];
  }
  for (const key of ['runId','scenarioId','windowId'] as const) if (value[key] !== undefined) identity[key] = value[key];
  if (value[ENGINE_SCOPE]) identity[ENGINE_SCOPE] = value[ENGINE_SCOPE];
  return identity;
}
export function currentEngineObservationContext(): EngineObservationContext { return resolveEngineObservationContext(); }
export function withEngineObservationContext<T>(value: EngineObservationContext, task: () => T): T {
  return context.run(resolveEngineObservationContext(value), task);
}
export function observationId(): string { return randomUUID(); }
export function observationHasher() { return createHmac('sha256', scopeOf()?.options.fingerprintKey ?? fingerprintKey); }
export function observationFingerprintDomain(): string { const active = scopeOf()?.options; return active?.fingerprintDomain ?? `process:${active?.processInstanceId ?? process.pid}`; }
/** Local child only. Caller must remove these values from tool subprocess environments. */
export function engineObservationChildEnvironment(): Record<string, string> {
  const scope = scopeOf();
  return scope?.policy.enabled && scope.modules.get('engine.pi') ? { CINDY_COLLECTION_KEY: Buffer.from(scope.options.fingerprintKey ?? fingerprintKey).toString('hex'),
    CINDY_COLLECTION_DOMAIN: observationFingerprintDomain(), CINDY_COLLECTION_POLICY: JSON.stringify(scope.policy) } : {};
}
export function observationFingerprint(value: string | Uint8Array): string {
  const active = scopeOf()?.options;
  try { if (!active?.fingerprintKey && active?.fingerprint) return active.fingerprint(value); } catch { /* Host observer unavailable. */ }
  return observationHasher().update(value).digest('hex');
}
export function observedMeasurement(name: string, value: unknown,
  unit: PerformanceMeasurement['unit'], missingReason = 'not-exposed-at-this-boundary'): PerformanceMeasurement {
  return collectionMeasurement(name, typeof value === 'number' ? value : null, unit,
    { missingStatus: 'unavailable', invalidStatus: 'unavailable', missingReason });
}
function engineEvent(scope: EngineScope, eventName: string, capability: PerformanceObservation['capability'], source: string,
  attributes: NonNullable<PerformanceObservation['attributes']>, measurements: PerformanceMeasurement[], identity: EngineObservationContext): PerformanceObservation {
  const active = scope.options;
  const { runId, scenarioId, windowId, [ENGINE_SCOPE]: _scope, ...eventIdentity } = resolveEngineObservationContext(identity);
  void _scope;
  return { schemaVersion: PERFORMANCE_OBSERVATION_SCHEMA_VERSION, eventName, capability, source,
    processInstanceId: active.processInstanceId, processRole: active.processRole ?? 'main', clockDomain: `monotonic:${active.processInstanceId}`,
    monotonicMs: performance.now(), wallClockAnchor: anchor, platform: process.platform, sequence: ++sequence,
    sequenceScope: `engine:${active.processInstanceId}`, ...(active.buildId ? { buildId: active.buildId } : {}),
    ...(runId ? { runId } : {}), ...(scenarioId ? { scenarioId } : {}), ...eventIdentity,
    attributes: { ...attributes, windowId: windowId ?? null, producerId: `engine:${active.processInstanceId}` }, measurements,
    quality: { status: 'collected', tier: active.tier ?? 'real-path' } };
}
/** Callers pass only explicit metadata allowlists, never provider objects or errors. */
export function observeEngineEvent(eventName: string, capability: PerformanceObservation['capability'],
  source: string, attributes: NonNullable<PerformanceObservation['attributes']> = {},
  measurements: PerformanceMeasurement[] = [], identity: EngineObservationContext = {}): void {
  const scope = scopeOf(identity);
  if (!scope) return;
  try {
    const result = scope.sdk.emit(eventName, () => engineEvent(scope, eventName, capability, source, attributes, measurements, identity));
    totals[result] = Math.min(Number.MAX_SAFE_INTEGER, totals[result] + 1);
  } catch { /* Observation is optional and cannot affect execution. */ }
}

/** Preserve the original error; do not persist its message, headers or cause text. */
export function observationError(error: unknown): { errorClass: string; httpStatus: number | null; errorReason: string } {
  const visited = new Set<unknown>();
  let current = error;
  let status: number | null = null;
  let aborted = false;
  let bodyExceeds = false;
  for (let depth = 0; current && typeof current === 'object' && depth < 8 && !visited.has(current); depth++) {
    visited.add(current);
    const e = current as { status?: unknown; statusCode?: unknown; httpStatus?: unknown; name?: unknown; cause?: unknown; message?: unknown };
    const code = e.status ?? e.statusCode ?? e.httpStatus;
    if (typeof code === 'number' && code >= 100 && code <= 599) status = code;
    if (e.name === 'AbortError') aborted = true;
    if (typeof e.message === 'string') bodyExceeds ||= /(?:request\s+body|body\s+size|payload).{0,40}(?:exceeds|too\s+large|size\s+limit)|body\s+exceeds/i.test(e.message.slice(0, 8192));
    current = e.cause;
  }
  return { errorClass: aborted ? 'cancelled' : status !== null && status < 400 ? 'none' : status === 413 ? 'payload-too-large'
    : status === 409 ? 'conflict' : status === 400 ? 'invalid-request'
    : status === 429 ? 'rate-limit' : status !== null && status >= 500 ? 'server-error'
    : status !== null ? 'http-error' : 'transport-or-unknown', httpStatus: status,
    errorReason: aborted ? 'cancelled' : status === 400 && bodyExceeds ? 'body-exceeds'
      : status === 400 ? 'bad-request-unspecified' : status === 413 ? 'payload-too-large'
      : status === 409 ? 'operation-conflict' : status === 429 ? 'rate-limit'
      : status !== null && status >= 500 ? 'upstream-5xx' : 'unspecified' };
}

export function observeEngineSpan<T>(name: string, capability: PerformanceObservation['capability'],
  source: string, task: () => T, attributes: NonNullable<PerformanceObservation['attributes']> = {}): T {
  const scope = scopeOf();
  if (!scope?.policy.enabled) return task();
  if (!engineObservationEnabled(`${name}.start`) || !engineObservationEnabled(`${name}.end`)) return task();
  let identity = currentEngineObservationContext();
  let failure: unknown;
  const span = scope.sdk.span({ startName: `${name}.start`, endName: `${name}.end`, now: () => performance.now(),
    context: () => identity = { ...identity, spanId: observationId(), parentSpanId: identity.spanId },
    start: owner => engineEvent(scope, `${name}.start`, capability, source, attributes, [], owner),
    end: (owner, terminal, duration, missingReason) => engineEvent(scope, `${name}.end`, capability, source,
      { ...attributes, outcome: terminal === 'success' ? 'completed' : terminal === 'cancel' ? 'cancelled' : 'failed',
        ...(terminal === 'success' ? {} : observationError(failure)) },
      [observedMeasurement('duration', duration, 'ms', missingReason ?? 'not-exposed-at-this-boundary')], owner),
  });
  const finish = (error: unknown) => { failure = error; span.finish(observationError(error).errorClass === 'cancelled' ? 'cancel' : 'error'); };
  try {
    const value = withEngineObservationContext(identity, task);
    if (value && typeof (value as unknown as Promise<unknown>).then === 'function') {
      return (Promise.resolve(value).then(result => { span.finish('success'); return result; },
        error => { finish(error); throw error; })) as T;
    }
    span.finish('success');
    return value;
  } catch (error) { finish(error); throw error; }
}

/** Undici emits once per actual request, including its own redirects/retries. No body consumption. */
function installHttpDiagnostics(): () => void {
  const requests = new WeakMap<object, { identity: EngineObservationContext; started: number }>();
  const subscriptions: Array<[string, (message: unknown) => void]> = [];
  type DiagnosticMessage = { request: object & { method?: string; contentLength?: number };
    response?: { statusCode?: number }; error?: unknown; process?: ChildProcess };
  const subscribe = (name: string, callback: (message: DiagnosticMessage) => void) => {
    const safe = (message: unknown) => { try { callback(message as DiagnosticMessage); } catch { /* Unsupported diagnostic shape. */ } };
    channel(name).subscribe(safe);
    subscriptions.push([name, safe]);
  };
  subscribe('child_process', ({ process: child }) => {
    const identity = context.getStore();
    if (!identity?.spanId || !child?.once || !engineObservationEnabled('process.spawn', identity)) return;
    const childInstanceId = observationId();
    const started = performance.now();
    child.once('spawn', () => observeEngineEvent('process.spawn', 'D02', 'node.child_process',
      { childInstanceId, pid: typeof child.pid === 'number' ? child.pid : null, mode: 'async-spawn',
        startTimeSource: 'spawn-event-not-os-birth' },
      [observedMeasurement('osStartTime', null, 'ms', 'not-exposed-by-node-spawn')], identity));
    child.once('exit', (code: number | null, signal: string | null) => observeEngineEvent('process.exit', 'D02', 'node.child_process',
      { childInstanceId, pid: typeof child.pid === 'number' ? child.pid : null, exitCode: code, signal,
        confirmedExit: true }, [observedMeasurement('observedLifetime', performance.now() - started, 'ms')], identity));
  });
  subscribe('undici:request:create', ({ request }) => {
    const parent = context.getStore();
    // Restrict collection to explicitly observed production calls, never account/auth traffic.
    if (!parent?.attemptId || !request || typeof request !== 'object' || !engineObservationEnabled('http.physical.start', parent)) return;
    // CONNECT establishes a tunnel; it is not a model HTTP request.
    if (request.method === 'CONNECT') {
      observeEngineEvent('http.proxy-connect', 'D02', 'undici:request:create', { layer: 'transport' },
        [observedMeasurement('connectAttempt', 1, 'count')], parent);
      return;
    }
    const identity = { ...parent, parentSpanId: parent.spanId ?? parent.attemptId, spanId: observationId() };
    requests.set(request, { identity, started: performance.now() });
    pendingPhysicalRequests++;
    observeEngineEvent('http.physical.start', 'D06', 'undici:request:create',
      { layer: 'transport', boundary: 'physical-http-request', redirectOrRetryRelation: 'unknown' },
      [observedMeasurement('physicalAttemptCount', 1, 'count'),
        observedMeasurement('contentLength', request.contentLength, 'bytes')], identity);
  });
  subscribe('undici:request:bodySent', ({ request }) => {
    const state = requests.get(request);
    if (!state) return;
    observeEngineEvent('http.physical.sent', 'D06', 'undici:request:bodySent',
      { layer: 'transport', boundary: 'request-body-sent' },
      [observedMeasurement('physicalRequestCount', 1, 'count')], state.identity);
  });
  subscribe('undici:request:headers', ({ request, response }) => {
    const state = requests.get(request);
    if (!state) return;
    observeEngineEvent('http.physical.headers', 'D06', 'undici:request:headers',
      { layer: 'transport', httpStatus: typeof response?.statusCode === 'number' ? response.statusCode : null },
      [observedMeasurement('timeToHeaders', performance.now() - state.started, 'ms')], state.identity);
  });
  for (const terminal of ['trailers', 'error']) subscribe(`undici:request:${terminal}`, ({ request, error }) => {
    const state = requests.get(request);
    if (!state) return;
    requests.delete(request);
    pendingPhysicalRequests--;
    observeEngineEvent('http.physical.end', 'D06', `undici:request:${terminal}`,
      { layer: 'transport', outcome: terminal === 'error' ? 'failed' : 'completed',
        ...(terminal === 'error' ? observationError(error) : {}) },
      [observedMeasurement('duration', performance.now() - state.started, 'ms')], state.identity);
    reconcileHttpDiagnostics();
  });
  return () => { for (const [name, callback] of subscriptions) channel(name).unsubscribe(callback); };
}
