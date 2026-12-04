import { observeEngineEvent, observedMeasurement, type EngineObservationContext } from '../../observability.js';

/** Local runtime-authenticated envelope; only per-field numeric/enum/hash allowlists cross into the sink. */
export function collectPiRequestReceipt(value: unknown, runtimeId: string, owner: EngineObservationContext): void {
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (row.phase === 'preparation-start' || row.phase === 'preparation-end') {
    const preparation = count(row.preparationSequence);
    if (!preparation) return;
    observeEngineEvent(`pi.${row.phase}`, 'D12', 'pi.runtime.prepareRequest', {
      runtimeId, preparationSequence: preparation, boundary: 'before-provider-dispatch',
      outcome: row.phase === 'preparation-start' ? 'started' : row.outcome === 'completed' ? 'completed' : 'failed',
      errorClass: row.errorClass === 'cancelled' ? 'cancelled' : row.errorClass === 'preparation-error' ? 'preparation-error' : 'none',
      providerDispatched: false, status: typeof row.status === 'number' && row.status >= 100 && row.status <= 599 ? row.status : null,
    }, row.phase === 'preparation-end' ? [observedMeasurement('duration', row.durationMs, 'ms')] : [],
    { ...owner, attemptId: `${runtimeId}:prepare:${preparation}`, parentSpanId: owner.attemptId });
    return;
  }
  const sequence = count(row.requestSequence);
  const attempt = count(row.transportAttempt);
  if (!sequence || attempt === undefined || !['request-start','dispatch','structure','reasoning','reasoning-timing','segment','cache-marker','structure-unavailable','observer-cost','headers','failed','usage'].includes(String(row.phase))) return;
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
  const pick = (value: unknown, allowed: string[]) => typeof value === 'string' && allowed.includes(value) ? value : 'unknown';
  const attemptId = `${runtimeId}:${sequence}:${attempt}`;
  const identity = { ...owner, attemptId, parentSpanId: owner.attemptId };
  const attributes: Record<string, string | number | boolean | null> = { runtimeId, requestSequence: sequence,
    preparationSequence: count(row.preparationSequence) ?? null,
    transportAttempt: attempt, parentAttemptId: attempt > 1 ? `${runtimeId}:${sequence}:${attempt - 1}` : owner.parentSpanId ?? owner.attemptId ?? null,
    parentRetryAttemptId: owner.parentSpanId ?? null,
    logicalRequestId: `${runtimeId}:${sequence}`, layer: 'sdk',
    fingerprintDomain: typeof row.fingerprintDomain === 'string' && /^[a-zA-Z0-9:._-]{1,128}$/.test(row.fingerprintDomain) ? row.fingerprintDomain : 'unavailable' };
  const phase = String(row.phase);
  if (phase === 'request-start') {
    observeEngineEvent('pi.request.preparation', 'D12', 'pi.runtime.prepareRequest', { ...attributes,
      boundary: 'prepared-runtime-reference-before-provider-stream' }, [], identity);
  } else if (phase === 'dispatch') {
    observeEngineEvent('pi.request.payload', 'D08', 'pi.native-fetch', { ...attributes,
      fingerprint: digest(row.bodyFingerprint), byteBoundary: 'actual-fetch-body',
      route: pick(row.route, ['explicit-proxy','native-route-unavailable']), physicalSend: 'not-exposed-by-fetch' },
      [observedMeasurement('bodyBytes', row.bodyBytes, 'bytes'), observedMeasurement('nativeFetchInvocationCount', 1, 'count'),
        observedMeasurement('physicalRequestCount', null, 'count', 'fetch-does-not-expose-native-physical-send')], identity);
    const images = row.images as Record<string, unknown> | null;
    observeEngineEvent('pi.request.images', 'D08', 'pi.native-fetch', attributes,
      ['embeddedImageCount','externalImageCount','imageBase64Bytes','imageDecodedBytes'].map(name =>
        observedMeasurement(name, images?.complete === true ? images[name] : null, name.endsWith('Bytes') ? 'bytes' : 'count')), identity);
  } else if (phase === 'structure') {
    observeEngineEvent('pi.request.structure', 'D09', 'pi.native-fetch', { ...attributes,
      modelFingerprint: digest(row.modelFingerprint), toolsetFingerprint: digest(row.toolsetFingerprint),
      modelTransition: pick(row.modelTransition, ['A-B-A','same-model','changed-or-first']), systemCacheHit: 'unknown',
      cacheWarmth: 'unknown' }, [observedMeasurement('toolCount', row.toolCount, 'count')], identity);
  } else if (phase === 'reasoning') {
    const efforts = ['off','none','disabled','minimal','low','medium','high','xhigh','max','enabled','adaptive','ultra','omit'];
    observeEngineEvent('pi.request.reasoning', 'D10', 'pi.native-fetch', { ...attributes,
      modelFingerprint: digest(row.modelFingerprint), requestedReasoning: pick(row.requestedReasoning, efforts), wireReasoning: pick(row.wireReasoning, efforts),
      effectiveBoundary: 'wire-not-provider-internal' }, [], identity);
  } else if (phase === 'segment') {
    observeEngineEvent('pi.request.segment', 'D09', 'pi.native-fetch', { ...attributes,
      source: pick(row.source, ['instructions','system', ...['messages','input'].flatMap(k => ['user','system','assistant','tool','developer','unknown'].map(r => `${k}.${r}`))]),
      order: count(row.order) ?? null, fingerprint: digest(row.fingerprint),
      cacheMarker: pick(row.cacheMarker, ['ephemeral','absent']), cacheTtl: pick(row.cacheTtl, ['1h','5m']), systemCacheHit: 'unknown' },
      [observedMeasurement('utf8Bytes', row.utf8Bytes, 'bytes'),
        observedMeasurement('cachedTokens', null, 'count', 'provider-segment-cache-hit-not-exposed')], identity);
  } else if (phase === 'cache-marker') {
    observeEngineEvent('pi.request.cache-marker', 'D09', 'pi.native-fetch', { ...attributes,
      source: pick(row.source, ['top-level','tool','image','non-text-block']), order: count(row.order) ?? null,
      cacheMarker: pick(row.cacheMarker, ['ephemeral']), cacheTtl: pick(row.cacheTtl, ['1h','5m']), systemCacheHit: 'unknown' }, [], identity);
  } else if (phase === 'usage') {
    observeEngineEvent('pi.request.usage', 'D10', 'pi.native-provider', { ...attributes, systemCacheHit: 'unknown', usageSource: 'native-provider-receipt' },
      ['input','output','reasoning','cacheRead','cacheWrite'].map(key => observedMeasurement(`${key}Tokens`, row[key], 'count')), identity);
    observeEngineEvent('pi.request.cache-usage', 'D09', 'pi.native-provider', { ...attributes,
      cacheAttribution: 'request-total-not-segment', systemCacheHit: 'unknown' },
      [observedMeasurement('cachedTokens', row.cacheRead, 'count'), observedMeasurement('cacheWriteTokens', row.cacheWrite, 'count')], identity);
  } else if (phase === 'reasoning-timing') {
    const pairStatus = pick(row.pairStatus, ['paired','missing-start','missing-end','clock-invalid']);
    if (pairStatus === 'unknown') return;
    observeEngineEvent('pi.request.reasoning-timing', 'D10', 'pi.native-provider', { ...attributes,
      boundary: 'provider-event-arrival-not-internal', pairStatus, blockIndex: count(row.blockIndex) ?? null },
      [observedMeasurement('observedReasoningStreamDuration', pairStatus === 'paired' ? row.observedReasoningStreamDuration : null, 'ms',
        pairStatus === 'missing-start' ? 'missing-thinking-start' : pairStatus === 'missing-end' ? 'missing-thinking-end' : 'clock-invalid'),
      observedMeasurement('reasoningDuration', null, 'ms', 'provider-internal-duration-not-exposed')], identity);
  } else {
    observeEngineEvent(`pi.request.${phase}`, phase === 'observer-cost' ? 'D15' : 'D06', 'pi.native-fetch', { ...attributes,
      status: typeof row.status === 'number' && row.status >= 100 && row.status <= 599 ? row.status : null,
      outcome: pick(row.outcome, ['fetch-threw','cancelled','transport-error']),
      reason: pick(row.reason, ['non-json-body','bounded-parser-or-unmaterialized-body']) },
      [observedMeasurement('duration', row.durationMs, 'ms')], identity);
  }
}
