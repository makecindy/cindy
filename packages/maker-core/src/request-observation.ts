import { engineObservationEnabled, engineModuleEnabled, observationFingerprint, observationId, observeEngineEvent,
  observedMeasurement, observationError, withEngineObservationContext,
  currentEngineObservationContext, retainEngineTransportObservation, type EngineObservationContext } from './observability.js';
import { observationFingerprintDomain } from './observability.js';
import { requestToolCount } from './request-tool-count.js';
import { serializedImageMeasurements } from './serialized-image-observation.js';

export interface RequestObservationOptions extends EngineObservationContext {
  source: string;
  layer?: 'host' | 'sdk' | 'transport';
  wire?: string;
  requestedReasoning?: string;
  selection?: 'default' | 'explicit' | 'unknown';
}

/** Summarize existing serialized bytes only. Streams, Request bodies and FormData are never cloned. */
export function observeSerializedRequest(body: unknown, meta: RequestObservationOptions): void {
  if (!engineModuleEnabled('engine.request', meta)) return;
  const wantsStructure = ['request.images','request.toolset','request.reasoning','request.prompt-segment','request.cache-conditions']
    .some(name => engineObservationEnabled(name, meta));
  if (!wantsStructure && !engineObservationEnabled('request.payload', meta)) return;
  const started = performance.now();
  try {
    const bytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8')
      : body instanceof Uint8Array ? body.byteLength : null;
    const fingerprint = engineObservationEnabled('request.payload') && (typeof body === 'string' || body instanceof Uint8Array)
      ? observationFingerprint(body) : null;
    observeEngineEvent('request.payload', 'D08', meta.source,
      { fingerprint, fingerprintDomain: observationFingerprintDomain(), encoding: typeof body === 'string' ? 'utf8-serialized-body' : 'serialized-body-bytes',
        compression: 'unknown', imageSource: 'wire-structure', knownLimit: null },
      [observedMeasurement('bodyBytes', bytes, 'bytes', 'body-not-materialized-at-boundary')], meta);
    // Parsing is bounded; payload length/fingerprint above remain exact for arbitrarily large buffers.
    // Existing object serializers can call observeRequestStructure before encoding for large images.
    if (wantsStructure && typeof body === 'string' && bytes !== null && bytes <= 1024 * 1024) {
      try { observeRequestStructure(JSON.parse(body), meta); } catch { /* Not JSON. */ }
    } else if (wantsStructure) {
      if (engineObservationEnabled('request.images') && (typeof body === 'string' || body instanceof Uint8Array)) {
        const images = serializedImageMeasurements(body);
        observeEngineEvent('request.images', 'D08', meta.source,
          { source: 'serialized-body-token-scan', traversalComplete: images.complete, imageOrigin: 'unknown' },
          ['embeddedImageCount', 'externalImageCount', 'imageBase64Bytes', 'imageDecodedBytes'].map(name =>
            observedMeasurement(name, images.complete ? images[name as keyof typeof images] as number : null,
              name.endsWith('Bytes') ? 'bytes' : 'count', 'escaped-image-or-depth-limit')), meta);
      }
      observeEngineEvent('request.structure-unavailable', 'D09', meta.source,
        { reason: bytes === null ? 'body-not-materialized' : 'bounded-parser-skipped', systemCacheHit: 'unknown' },
        [observedMeasurement('segments', null, 'count', 'bounded-parser-skipped')], meta);
    }
    observeEngineEvent('observer.request-cost', 'D15', meta.source, {},
      [observedMeasurement('observerDuration', performance.now() - started, 'ms')], meta);
  } catch { /* Observation cannot reject or mutate a request. */ }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const safeEffort = (value: unknown): string =>
  typeof value === 'string' && ['none','off','disabled','minimal','low','medium','high','xhigh','max','enabled','adaptive'].includes(value)
    ? value : value === undefined ? 'omit' : 'unknown';

/** Reads the actual final object. No prompt text, tool names, URLs, file paths or image data escapes. */
export function observeRequestStructure(input: unknown, meta: RequestObservationOptions): void {
  if (!engineModuleEnabled('engine.request', meta)) return;
  try {
    const body = record(input);
    if (!body) return;
    const toolset = engineObservationEnabled('request.toolset') && Array.isArray(body.tools) ? JSON.stringify(body.tools) : undefined;
    observeEngineEvent('request.toolset', 'D09', meta.source, {
      fingerprint: toolset === undefined ? null : observationFingerprint(toolset),
      fingerprintDomain: observationFingerprintDomain(), boundary: 'final-request-tools',
    }, [observedMeasurement('toolsetUtf8Bytes', toolset === undefined ? null : Buffer.byteLength(toolset), 'bytes')], meta);
    if (engineObservationEnabled('request.reasoning', meta)) {
    const effective = body.reasoning_effort ?? record(body.reasoning)?.effort ?? record(body.thinking)?.type;
    observeEngineEvent('request.reasoning', 'D10', meta.source, {
      wire: meta.wire ?? 'unknown', selection: meta.selection ?? 'unknown',
      requestedReasoning: safeEffort(meta.requestedReasoning), effectiveReasoning: safeEffort(effective),
      effectiveBoundary: 'outgoing-request-not-provider-internal', thinkingType: safeEffort(record(body.thinking)?.type),
      reasoningEffortField: safeEffort(body.reasoning_effort ?? record(body.reasoning)?.effort),
      modelFingerprint: typeof body.model === 'string' ? observationFingerprint(body.model) : null,
    }, [observedMeasurement('thinkingBudgetTokens', record(body.thinking)?.budget_tokens, 'count')], meta);
    }
    let order = 0;
    let images = 0;
    let base64Bytes = 0;
    let decodedBytes = 0;
    let externalImages = 0;
    let visited = 0;
    let traversalComplete = true;
    const walkImages = (value: unknown, depth = 0): void => {
      if (depth > 32 || ++visited > 20000) { traversalComplete = false; return; }
      if (Array.isArray(value)) { for (const item of value) walkImages(item, depth + 1); return; }
      const item = record(value);
      if (!item) return;
      const source = record(item.source);
      let data: string | undefined;
      if (item.type === 'image' && source?.type === 'base64' && typeof source.data === 'string') data = source.data;
      const url = typeof item.image_url === 'string' ? item.image_url : record(item.image_url)?.url;
      if (typeof url === 'string') {
        const comma = url.startsWith('data:image/') ? url.indexOf(';base64,') : -1;
        if (comma >= 0) data = url.slice(comma + 8); else externalImages++;
      }
      if (data !== undefined) {
        images++;
        base64Bytes += Buffer.byteLength(data, 'utf8');
        // Base64 is ASCII on these provider contracts. No decode allocation just for observation.
        decodedBytes += Math.max(0, Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0));
      }
      for (const [key, child] of Object.entries(item)) {
        if (key !== 'data' && key !== 'image_url' && key !== 'url') walkImages(child, depth + 1);
      }
    };
    if (engineObservationEnabled('request.images')) walkImages(body);
    observeEngineEvent('request.images', 'D08', meta.source,
      { source: 'final-request-structure', imageOrigin: 'unknown', traversalComplete },
      [observedMeasurement('embeddedImageCount', traversalComplete ? images : null, 'count', 'traversal-limit'),
        observedMeasurement('externalImageCount', traversalComplete ? externalImages : null, 'count', 'traversal-limit'),
        observedMeasurement('imageBase64Bytes', traversalComplete ? base64Bytes : null, 'bytes', 'traversal-limit'),
        observedMeasurement('imageDecodedBytes', traversalComplete ? decodedBytes : null, 'bytes', 'traversal-limit')], meta);
    const segment = (source: string, value: unknown, cacheControl?: unknown): void => {
      // Only stringify a segment if bounded; strings already exist and need no second serialization.
      if (order >= 256 || !engineObservationEnabled('request.prompt-segment')) return;
      const text = typeof value === 'string' ? value : undefined;
      if (text === undefined) return;
      const cache = record(cacheControl);
      observeEngineEvent('request.prompt-segment', 'D09', meta.source,
        { source, order: order++, fingerprint: observationFingerprint(text), fingerprintDomain: observationFingerprintDomain(),
          systemCacheHit: 'unknown', attribution: 'wire-field',
          cacheMarker: cacheControl == null ? 'absent' : cache?.type === 'ephemeral' ? 'ephemeral' : 'unknown',
          cacheTtl: cache?.ttl === '5m' || cache?.ttl === '1h' ? cache.ttl : null,
          byteBoundary: 'decoded-wire-string-utf8' },
        [observedMeasurement('utf8Bytes', Buffer.byteLength(text), 'bytes')], meta);
    };
    if (engineObservationEnabled('request.prompt-segment', meta)) {
    segment('instructions', body.instructions);
    segment('system', body.system);
    if (Array.isArray(body.system)) for (const block of body.system) segment('system', block?.text, block?.cache_control);
    for (const key of ['messages', 'input']) {
      if (typeof body[key] === 'string') segment(key, body[key]);
      if (!Array.isArray(body[key])) continue;
      for (const message of body[key]) {
        const role = ['system','developer','user','assistant','tool'].includes(message?.role) ? message.role : 'unknown';
        segment(`${key}.${role}`, message?.content);
        if (Array.isArray(message?.content)) for (const block of message.content) segment(`${key}.${role}`, block?.text, block?.cache_control);
      }
    }
    }
    if (engineObservationEnabled('request.cache-conditions', meta)) observeEngineEvent('request.cache-conditions', 'D09', meta.source,
      { systemCacheHit: 'unknown', cacheRetention: typeof body.cacheRetention === 'string' && ['short','long','none'].includes(body.cacheRetention) ? body.cacheRetention : null,
        topLevelMarkerPresent: body.cache_control != null, markerCoverage: 'top-level-and-text-segments', segmentLimitReached: order >= 256 },
      [observedMeasurement('toolCount', requestToolCount(body, meta.wire), 'count')], meta);
  } catch { /* Metadata only. */ }
}

/** One host invocation; physical sends are ONLY counted by undici diagnostic events. */
export async function observeFetch<T extends { status: number }>(meta: RequestObservationOptions,
  body: unknown, invoke: () => Promise<T>): Promise<T> {
  if (!engineModuleEnabled('engine.request', meta)) return invoke();
  const parent = currentEngineObservationContext();
  const identity = { ...parent, ...meta, operationId: meta.operationId ?? parent.operationId,
    attemptId: meta.attemptId ?? parent.attemptId ?? observationId(),
    spanId: observationId(), parentSpanId: meta.parentSpanId ?? parent.spanId };
  for (const key of ['runId','scenarioId','windowId'] as const)
    if (identity[key] === undefined) identity[key] = parent[key] ?? null;
  const started = performance.now();
  withEngineObservationContext(identity, () => observeSerializedRequest(body, identity));
  observeEngineEvent('request.dispatch', 'D06', meta.source,
    { layer: meta.layer ?? 'host', boundary: 'fetch-invocation', logicalRequestRelation: meta.operationId ? 'known' : 'unknown' },
    [observedMeasurement('fetchInvocationCount', 1, 'count')], identity);
  const releaseTransport = retainEngineTransportObservation(identity);
  try {
    const result = await withEngineObservationContext(identity, invoke);
    observeEngineEvent('request.headers', 'D06', meta.source,
      { layer: meta.layer ?? 'host', ...observationError({ status: result.status }) },
      [observedMeasurement('timeToHeaders', performance.now() - started, 'ms')], identity);
    return result;
  } catch (error) {
    observeEngineEvent('request.failed', 'D06', meta.source, { layer: meta.layer ?? 'host', ...observationError(error) },
      [observedMeasurement('duration', performance.now() - started, 'ms')], identity);
    throw error;
  } finally { releaseTransport(); }
}
