import { requestToolCount, requestWire } from '../../request-tool-count.js';
import { serializedImageMeasurements } from '../../serialized-image-observation.js';
import { collectionEnabled } from '@cindy/maker-shared/performance-sdk';

/** This function is embedded in the local Pi extension. It never changes payloads or consumes streams.
 * Dynamic provider objects are a native Pi port, not a persisted event/schema.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function installWithToolObservation(pi: any, ports: any, countTools: typeof requestToolCount, classifyWire: typeof requestWire) {
  const { AsyncLocalStorage, createHmac, images, environment, surface } = ports;
  const key = environment.CINDY_COLLECTION_KEY;
  const domain = environment.CINDY_COLLECTION_DOMAIN;
  const policyText = environment.CINDY_COLLECTION_POLICY;
  delete environment.CINDY_COLLECTION_KEY;
  delete environment.CINDY_COLLECTION_DOMAIN;
  delete environment.CINDY_COLLECTION_POLICY;
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || typeof domain !== 'string') return;
  let policy: unknown;
  try { policy = typeof policyText === 'string' ? JSON.parse(policyText) : undefined; } catch { return; }
  const enabled = (capability: string) => policy === undefined ||
    typeof ports.isEnabled === 'function' && ports.isEnabled(policy, { capability, module: 'engine.pi' });
  if (!['D06','D07','D08','D09','D10','D12','D15'].some(enabled)) return;
  const salt = Buffer.from(key, 'hex');
  const fingerprint = (value: string | Uint8Array) => createHmac('sha256', salt).update(value).digest('hex');
  const active = new AsyncLocalStorage();
  const installed = new WeakMap();
  let requestSequence = 0;
  let preparationSequence = 0;
  let previousModel: string | undefined;
  let beforePreviousModel: string | undefined;
  const safeEffort = (value: unknown) => typeof value === 'string' &&
    ['off','none','disabled','minimal','low','medium','high','xhigh','max','enabled','adaptive','ultra'].includes(value) ? value : value === undefined ? 'omit' : 'unknown';
  // One runtime-local proxy; no auth/MCP/extension request is observed outside a provider scope.
  const originalFetch = surface.fetch;
  surface.fetch = new Proxy(originalFetch, {
    apply(target, receiver, args) {
      const state = active.getStore();
      if (!state) return Reflect.apply(target, receiver, args);
      if (!['D06','D08','D09','D10','D15'].some(enabled)) return Reflect.apply(target, receiver, args);
      const [input, init] = args;
      let modelUrl = false;
      let wire: string | undefined;
      try {
        const pathname = new URL(typeof input === 'string' ? input : input.url).pathname;
        wire = classifyWire(pathname);
        modelUrl = wire !== undefined || /\/[^/]+:(?:streamGenerateContent|generateContent)\/?$/.test(pathname);
      }
      catch { /* Native fetch owns invalid URL errors. */ }
      if (!modelUrl) return Reflect.apply(target, receiver, args);
      const attempt = ++state.attempt;
      const started = performance.now();
      const emit = (phase: string, fields: Record<string, unknown>) => {
        try { state.notify({ phase, requestSequence: state.sequence, transportAttempt: attempt,
          fingerprintDomain: domain, ...fields }); } catch { /* Diagnostics cannot affect native IO. */ }
      };
      try {
        const body = init?.body;
        const materialized = enabled('D08') && (typeof body === 'string' || body instanceof Uint8Array);
        emit('dispatch', { bodyBytes: materialized ? typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength : null,
          bodyFingerprint: materialized ? fingerprint(body) : null,
          route: typeof init?.proxy === 'string' ? 'explicit-proxy' : 'native-route-unavailable',
          images: materialized ? images(body) : null,
          boundary: 'native-fetch-invocation-not-confirmed-physical-send' });
        if ((enabled('D09') || enabled('D10')) && typeof body === 'string' && Buffer.byteLength(body) <= 1024 * 1024) {
          try {
            const parsed = JSON.parse(body);
            const model = typeof parsed.model === 'string' ? fingerprint(parsed.model) : null;
            if (enabled('D10')) emit('reasoning', { modelFingerprint: model, requestedReasoning: state.requestedReasoning,
              wireReasoning: safeEffort(parsed.reasoning_effort ?? parsed.reasoning?.effort ?? parsed.thinking?.type) });
            if (enabled('D09')) emit('structure', { modelFingerprint: model,
              toolCount: countTools(parsed, wire),
              toolsetFingerprint: Array.isArray(parsed.tools) ? fingerprint(JSON.stringify(parsed.tools)) : null,
              modelTransition: model && previousModel && model !== previousModel && model === beforePreviousModel ? 'A-B-A'
                : model === previousModel ? 'same-model' : 'changed-or-first', cacheHit: 'unknown' });
            if (model && model !== previousModel) { beforePreviousModel = previousModel; previousModel = model; }
            let order = 0;
            let markerOrder = 0;
            const cacheMarker = (source: string, marker?: { type?: unknown; ttl?: unknown }) => {
              if (!enabled('D09') || marker == null || markerOrder >= 256) return;
              emit('cache-marker', { source, order: markerOrder++, cacheMarker: marker.type === 'ephemeral' ? 'ephemeral' : 'unknown',
                cacheTtl: marker.ttl === '1h' || marker.ttl === '5m' ? marker.ttl : null });
            };
            cacheMarker('top-level', parsed.cache_control);
            if (Array.isArray(parsed.tools)) for (const tool of parsed.tools) cacheMarker('tool', tool?.cache_control);
            const segment = (source: string, text: unknown, marker?: { type?: unknown; ttl?: unknown }) => {
              if (!enabled('D09') || typeof text !== 'string' || order >= 256) return;
              emit('segment', { source, order: order++, fingerprint: fingerprint(text), utf8Bytes: Buffer.byteLength(text),
                cacheMarker: marker?.type === 'ephemeral' ? 'ephemeral' : marker == null ? 'absent' : 'unknown',
                cacheTtl: marker?.ttl === '1h' || marker?.ttl === '5m' ? marker.ttl : null, cacheHit: 'unknown' });
            };
            segment('instructions', parsed.instructions); segment('system', parsed.system);
            if (Array.isArray(parsed.system)) for (const block of parsed.system) segment('system', block?.text, block?.cache_control);
            for (const field of ['messages','input']) if (Array.isArray(parsed[field])) for (const message of parsed[field]) {
              const source = field + '.' + (['user','system','assistant','tool','developer'].includes(message?.role) ? message.role : 'unknown');
              segment(source, message?.content);
              if (Array.isArray(message?.content)) for (const block of message.content) {
                segment(source, block?.text, block?.cache_control);
                if (typeof block?.text !== 'string') cacheMarker(['image','image_url','input_image'].includes(block?.type) ? 'image' : 'non-text-block', block?.cache_control);
              }
            }
          } catch { emit('structure-unavailable', { reason: 'non-json-body' }); }
        } else if (enabled('D09') || enabled('D10')) emit('structure-unavailable', { reason: 'bounded-parser-or-unmaterialized-body' });
        if (enabled('D15')) emit('observer-cost', { durationMs: performance.now() - started });
      } catch { /* Keep original arguments even when the summary fails. */ }
      let promise;
      try { promise = Reflect.apply(target, receiver, args); }
      catch (error) { emit('failed', { outcome: 'fetch-threw' }); throw error; }
      return Promise.resolve(promise as Promise<{ status: number }>).then(response => {
        emit('headers', { status: response.status, durationMs: performance.now() - started });
        return response;
      }, error => { emit('failed', { outcome: error?.name === 'AbortError' ? 'cancelled' : 'transport-error' }); throw error; });
    },
  });
  // Preserve native provider method arguments, return object and iterator semantics.
  // Both eager stream construction and each iterator advance carry their own request scope.
  const install = (ctx: { modelRegistry?: { runtime?: { prepareRequest?: (...args: unknown[]) => Promise<{ provider: object }> } };
    ui: { notify: (message: string, level: string) => void } }) => {
    const runtime = ctx.modelRegistry?.runtime;
    if (typeof runtime?.prepareRequest !== 'function' || installed.get(runtime) === runtime.prepareRequest) return;
    const original = runtime.prepareRequest;
    const wrapped = async function(this: unknown, ...args: unknown[]) {
      const preparation = ++preparationSequence;
      const preparationStarted = performance.now();
      const prepareEvent = (phase: string, fields: Record<string, unknown> = {}) => {
        try { ctx.ui.notify(ports.prefix + JSON.stringify({ phase, preparationSequence: preparation,
          fingerprintDomain: domain, ...fields }), 'info'); } catch { /* Observation cannot reject preparation. */ }
      };
      prepareEvent('preparation-start');
      let prepared;
      try { prepared = await Reflect.apply(original, this, args); }
      catch (error) {
        const failure = error as { name?: unknown; status?: unknown } | null;
        prepareEvent('preparation-end', { outcome: 'failed', durationMs: performance.now() - preparationStarted,
          errorClass: failure?.name === 'AbortError' ? 'cancelled' : 'preparation-error',
          status: typeof failure?.status === 'number' && failure.status >= 100 && failure.status <= 599 ? failure.status : null });
        throw error;
      }
      const preparationMs = performance.now() - preparationStarted;
      prepareEvent('preparation-end', { outcome: 'completed', durationMs: preparationMs });
      const provider = prepared?.provider;
      if (!provider) return prepared;
      return { ...prepared, provider: new Proxy(provider, { get(target, property, receiver) {
        if (property !== 'stream' && property !== 'streamSimple') return Reflect.get(target, property, receiver);
        const invoke = Reflect.get(target, property, target);
        if (typeof invoke !== 'function') return invoke;
        return function(this: unknown, ...streamArgs: unknown[]) {
          const sequence = ++requestSequence;
          const options = streamArgs[2] as { reasoning?: unknown; reasoningEffort?: unknown } | undefined;
          const state = { sequence, attempt: 0, requestedReasoning: safeEffort(options?.reasoning ?? options?.reasoningEffort),
            notify: (frame: unknown) => ctx.ui.notify(ports.prefix + JSON.stringify(frame), 'info') };
          const thinking = new Map<number, number>();
          const emitThinking = (index: number, pairStatus: string, elapsed: number | null) => {
            const valid = elapsed === null || Number.isFinite(elapsed) && elapsed >= 0;
            state.notify({ phase: 'reasoning-timing', requestSequence: sequence, transportAttempt: state.attempt,
              fingerprintDomain: domain, blockIndex: index, pairStatus: valid ? pairStatus : 'clock-invalid',
              observedReasoningStreamDuration: valid ? elapsed : null });
          };
          const finishThinking = () => {
            try { for (const index of thinking.keys()) emitThinking(index, 'missing-end', null); }
            catch { /* Preserve native cancellation/error identity. */ }
            finally { thinking.clear(); }
          };
          try { state.notify({ phase: 'request-start', requestSequence: sequence, transportAttempt: 0,
            fingerprintDomain: domain, preparationMs, preparationSequence: preparation }); } catch { /* Provider dispatch continues. */ }
          const stream = active.run(state, () => Reflect.apply(invoke, target, streamArgs));
          if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream;
          return new Proxy(stream, { get(eventStream, key) {
            if (key === Symbol.asyncIterator) return () => {
              const iterator = eventStream[Symbol.asyncIterator]();
              return new Proxy(iterator, { get(it, method) {
                const value = Reflect.get(it, method, it);
                return typeof value === 'function' ? (...values: unknown[]) => active.run(state, () => {
                  if (method === 'return' || method === 'throw') finishThinking();
                  let result;
                  try { result = Reflect.apply(value, it, values); }
                  catch (error) { finishThinking(); throw error; }
                  if (method !== 'next') return result;
                  return Promise.resolve(result as Promise<{ done?: boolean; value?: { type?: string; contentIndex?: number; message?: { usage?: Record<string, unknown> }; error?: { usage?: Record<string, unknown> } } }>).then(item => {
                    try {
                      const event = item?.value;
                      if (enabled('D10')) {
                        const index = event?.contentIndex;
                        if (event?.type === 'thinking_start' && Number.isSafeInteger(index) && index! >= 0 && thinking.size < 128) {
                          if (thinking.has(index!)) emitThinking(index!, 'missing-end', null);
                          thinking.set(index!, performance.now());
                        } else if (event?.type === 'thinking_end' && Number.isSafeInteger(index) && index! >= 0) {
                          const began = thinking.get(index!); thinking.delete(index!);
                          emitThinking(index!, began === undefined ? 'missing-start' : 'paired', began === undefined ? null : performance.now() - began);
                        }
                        if (item.done || event?.type === 'done' || event?.type === 'error') finishThinking();
                      }
                      const usage = event?.message?.usage ?? event?.error?.usage;
                      if ((enabled('D09') || enabled('D10')) && (event?.type === 'done' || event?.type === 'error') && usage) {
                        const fields: Record<string, number | null> = {};
                        for (const key of ['input','output','reasoning','cacheRead','cacheWrite'])
                          fields[key] = typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0 ? usage[key] : null;
                        state.notify({ phase: 'usage', requestSequence: sequence, transportAttempt: state.attempt,
                          fingerprintDomain: domain, ...fields });
                      }
                    } catch { /* Native event/result identity is preserved. */ }
                    return item;
                  }, error => { finishThinking(); throw error; });
                }) : value;
              } });
            };
            const value = Reflect.get(eventStream, key, eventStream);
            return typeof value === 'function' ? value.bind(eventStream) : value;
          } });
        };
      } }) };
    };
    runtime.prepareRequest = wrapped;
    installed.set(runtime, wrapped);
  };
  pi.on('session_start', (_event: unknown, ctx: Parameters<typeof install>[0]) => install(ctx));
  pi.on('before_agent_start', (_event: unknown, ctx: Parameters<typeof install>[0]) => install(ctx));
  return { install };
}

export function installPiRequestCollection(pi: Parameters<typeof installWithToolObservation>[0], ports: Parameters<typeof installWithToolObservation>[1]) {
  return installWithToolObservation(pi, ports, requestToolCount, requestWire);
}

export const PI_REQUEST_COLLECTION_SOURCE = `
const { installPiRequestCollection, serializedImageMeasurements, collectionEnabled } = (() => {
// esbuild/tsx may preserve function names using this local helper in .toString output.
const __name = (value, name) => Object.defineProperty(value, 'name', { value: name, configurable: true });
const requestToolCount = ${requestToolCount.toString()};
const requestWire = ${requestWire.toString()};
const install = ${installWithToolObservation.toString()};
const installPiRequestCollection = (pi, ports) => install(pi, ports, requestToolCount, requestWire);
const serializedImageMeasurements = ${serializedImageMeasurements.toString()};
const collectionEnabled = ${collectionEnabled.toString()};
return { installPiRequestCollection, serializedImageMeasurements, collectionEnabled };
})();
`;
