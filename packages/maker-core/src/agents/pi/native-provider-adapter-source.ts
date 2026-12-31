import { projectRequestImages, requestImageRejection } from '@cindy/model-providers';
import { isInputItemLimitRejection } from '@cindy/maker-shared/context-overflow-error';

export function nativeProviderAdapterAliases(
  nativeProviders: Array<{ id: string; name: string; adapterProvider?: string; apiKeyEnvVar?: string;
    sourceProviderId?: string; api?: string; headers?: Record<string, string>;
    models?: Array<{ id: string; wireId?: string; api?: string }>; modelIdAliases?: Record<string, string> }>,
  guestModelIds?: readonly string[],
  hosted = false,
): Array<{ id: string; name: string; provider: string; keyEnv?: string; cachedCodex?: boolean; remoteProviderId?: string; models?: Array<{ id: string; grant: string }> }> {
  return nativeProviders.flatMap((provider) => {
    const cachedCodex = !hosted && !guestModelIds && Boolean(provider.headers?.['x-cindy-pi-provider-id'])
      && (provider.api === 'openai-codex-responses' || provider.models?.some(model => model.api === 'openai-codex-responses'));
    const adapter = provider.adapterProvider ?? (hosted || guestModelIds || cachedCodex ? provider.id : undefined);
    const source = provider.sourceProviderId ?? provider.id;
    const models = guestModelIds ? (provider.models ?? []).flatMap(model => {
      const grant = guestModelIds.find(id => id === model.id || provider.modelIdAliases?.[id] === model.id
        || id === `${source === 'openai' ? 'chatgpt' : source}/${model.id}`);
      return grant ? [...new Set([model.id, model.wireId ?? model.id])].map(id => ({ id, grant })) : [];
    }) : undefined;
    return adapter ? [{
      id: provider.id,
      name: provider.name,
      provider: adapter,
      ...(cachedCodex ? { cachedCodex: true } : {}),
      ...(hosted && !guestModelIds ? { remoteProviderId: source } : {}),
      ...(provider.apiKeyEnvVar ? { keyEnv: provider.apiKeyEnvVar } : {}),
      ...(models ? { models } : {}),
    }]
      : [];
  });
}

export const PI_NATIVE_PROVIDER_ADAPTER_SOURCE = String.raw`
type CindyAdapterAlias = { id: string; name: string; provider: string; keyEnv?: string; cachedCodex?: boolean; remoteProviderId?: string; models?: Array<{ id: string; grant: string }> };
type CindyProviderRefreshSnapshot = {
  nonce: string;
  env: Record<string, string>;
  aliases: CindyAdapterAlias[];
};

const CINDY_DYNAMIC_KEY_ENV_PATTERN = /^CINDY_PI_KEY_[A-Z0-9_]+$/;
function cindyRefreshEnvAllowed(name: string): boolean {
  return CINDY_DYNAMIC_KEY_ENV_PATTERN.test(name)
    || name === 'CINDY_PI_SESSION_TOKEN'
    || name === 'CINDY_PI_API_KEY'
    || CINDY_FIXED_ADAPTER_KEYS.has(name);
}
const CINDY_FIXED_ADAPTER_KEYS = new Set([
  'CINDY_PI_OPENAI_PROXY_KEY',
  'CINDY_PI_XAI_PROXY_API_KEY',
]);

function parseCindyProviderRefreshSnapshot(raw: unknown, nonce: string): CindyProviderRefreshSnapshot | undefined {
  if (typeof raw !== 'string') return undefined;
  let payload: any;
  try { payload = JSON.parse(raw); } catch { return undefined; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.nonce !== nonce) return undefined;
  if (!payload.env || typeof payload.env !== 'object' || Array.isArray(payload.env)) return undefined;
  if (!Array.isArray(payload.aliases)) return undefined;
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(payload.env)) {
    if (!cindyRefreshEnvAllowed(name) || typeof value !== 'string') return undefined;
    env[name] = value;
  }
  const aliases: CindyAdapterAlias[] = [];
  const seen = new Set<string>();
  for (const alias of payload.aliases) {
    if (!alias || typeof alias !== 'object' || Array.isArray(alias)) return undefined;
    if (typeof alias.id !== 'string' || !alias.id || seen.has(alias.id)) return undefined;
    if (typeof alias.name !== 'string') return undefined;
    if (typeof alias.provider !== 'string' || !alias.provider) return undefined;
    if (alias.cachedCodex !== undefined && typeof alias.cachedCodex !== 'boolean') return undefined;
    if (alias.remoteProviderId !== undefined && (typeof alias.remoteProviderId !== 'string' || !alias.remoteProviderId)) return undefined;
    if (alias.keyEnv !== undefined && (
      typeof alias.keyEnv !== 'string'
      || !cindyRefreshEnvAllowed(alias.keyEnv)
      || !Object.hasOwn(env, alias.keyEnv)
    )) return undefined;
    if (alias.models !== undefined && (!Array.isArray(alias.models) || alias.models.some((model: any) =>
      !model || typeof model.id !== 'string' || !model.id || typeof model.grant !== 'string' || !model.grant))) return undefined;
    seen.add(alias.id);
    aliases.push({ id: alias.id, name: alias.name, provider: alias.provider,
      ...(alias.cachedCodex === true ? { cachedCodex: true } : {}),
      ...(alias.remoteProviderId ? { remoteProviderId: alias.remoteProviderId } : {}),
      ...(alias.keyEnv ? { keyEnv: alias.keyEnv } : {}),
      ...(alias.models ? { models: alias.models.map((model: any) => ({ id: model.id, grant: model.grant })) } : {}) });
  }
  return { nonce, env, aliases };
}

const cindyInputItemLimit = ${isInputItemLimitRejection.toString()};
function cindyAdapterError(error: any, alias: CindyAdapterAlias) {
  const prefix = alias.provider + ' API error (400):';
  const text = typeof error.errorMessage === 'string' ? error.errorMessage.trimStart() : '';
  return { ...error, provider: alias.id,
    ...(alias.provider !== alias.id && text.startsWith(prefix) && cindyInputItemLimit(text, alias.provider)
      ? { errorMessage: alias.id + text.slice(alias.provider.length) } : {}) };
}

const cindyProjectImages = ${projectRequestImages.toString()};
const cindyImageRejection = ${requestImageRejection.toString()};
const retainedImageFiles = new Map<string, string>();
let retainedImageBytes = 0;
function preserveRequestImage(data: string | Uint8Array, mime: string) {
  const home = process.env.PI_CODING_AGENT_DIR;
  const format = /^image\/(png|jpeg|webp|gif)$/i.exec(mime)?.[1];
  const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data);
  if (!home || !path.isAbsolute(home) || !format || !bytes.length) throw new Error('Cannot preserve the original image.');
  const digest = createHash('sha256').update(bytes).digest('hex');
  let file = retainedImageFiles.get(digest);
  if (!file) {
    if (retainedImageBytes + bytes.length > 512 * 1024 * 1024) throw new Error('Session image storage is full. Compact the conversation.');
    const dir = path.join(home, 'request-images');
    mkdirSync(dir, { mode: 0o700, recursive: true });
    if (realpathSync(dir) !== path.join(realpathSync(home), 'request-images')) throw new Error('Invalid session image directory.');
    file = path.join(dir, randomUUID() + '.' + format);
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    retainedImageFiles.set(digest, file);
    retainedImageBytes += bytes.length;
  }
  if (!lstatSync(file).isFile() || statSync(file).size !== bytes.length
    || createHash('sha256').update(readFileSync(file)).digest('hex') !== digest) throw new Error('Session image unavailable.');
  return 'Earlier image omitted. Use read on ' + JSON.stringify(file) + ' if needed.';
}

async function* streamWithImageLimit(budget: number | null, options: any, invoke: (opts: any) => any) {
  let high = budget ?? undefined;
  let rejected = Infinity;
  let rejectedBody: unknown;
  let delivered = false;
  const advice = 'Image count exceeds the request limit. Lower the image limit or compact the conversation.';
  for (let attempt = 0; attempt < 2; attempt++) {
    let status: number | undefined;
    let images = 0;
    let retry = false;
    const stream = invoke({ ...options,
      ...(attempt ? { maxRetries: 0 } : {}),
      onPayload: async (payload: unknown, model: unknown) => {
        options?.signal?.throwIfAborted();
        const next = attempt ? rejectedBody : await options?.onPayload?.(payload, model);
        const result = cindyProjectImages(next === undefined ? payload : next, high, preserveRequestImage);
        if (!attempt) rejectedBody = result.payload;
        images = result.images;
        if (images >= rejected) throw new Error(advice);
        return result.payload;
      },
      onResponse: async (response: { status: number }, model: unknown) => {
        status = status === undefined ? response.status : -1;
        return options?.onResponse?.(response, model);
      },
    });
    for await (const event of stream) {
      if (event.type === 'error') {
        const limit = cindyImageRejection(event.error?.errorMessage ?? '');
        if (!attempt && !delivered && status === 400 && limit !== undefined && images && !options?.signal?.aborted) {
          rejected = images;
          high = limit !== null && limit < images ? limit : Math.floor(images * 0.44);
          retry = true;
          break;
        }
        if ((attempt || (limit !== undefined && (status === 400 || status === undefined))) && !options?.signal?.aborted) {
          yield { ...event, error: { ...event.error, errorMessage: advice + (status === undefined
            ? ' HTTP status unavailable.' : ' HTTP ' + status + '.') } };
          return;
        }
      } else delivered = true;
      yield event;
    }
    if (!retry || options?.signal?.aborted) return;
  }
}

async function registerCindyNativeProviderAdapters(pi: any, cacheRecovery?: any) {
  let aliases: CindyAdapterAlias[] = [];
  try {
    const initial = JSON.parse(process.env.CINDY_PI_NATIVE_PROVIDER_ADAPTERS ?? '[]');
    if (Array.isArray(initial)) aliases = initial;
  } catch { /* A malformed startup hint cannot affect other Pi extensions. */ }
  const registered = new Set<string>();
  let cacheRuntime: any;
  let wrappedPrepare: any;
  let requestRoute: AbortController | undefined;
  function invalidateRequestRoute() {
    requestRoute?.abort();
    requestRoute = undefined;
  }
  function responsesRoute(model: any) {
    if (model?.api === 'openai-responses') {
      return (requestRoute ??= new AbortController()).signal;
    }
  }
  for (const event of ['model_select', 'session_switch', 'session_shutdown']) {
    pi.on(event, invalidateRequestRoute);
  }
  let apis: { lazyStream: any; envApiKeyAuth: any; getApiProvider: any } | undefined;
  async function loadApis() {
    if (!apis) {
      const [{ lazyStream, envApiKeyAuth }, { getApiProvider }] = await Promise.all([
        import('@earendil-works/pi-ai'),
        import('@earendil-works/pi-ai/compat'),
      ]);
      apis = { lazyStream, envApiKeyAuth, getApiProvider };
    }
    return apis;
  }
  // Inspect only the PNG signature and IHDR in the request copy. Pi keeps
  // the original image for replay with a different model.
  function grokImageContext(model: any, context: any) {
    if (model.api !== 'openai-responses' || !['grok-4.7', 'xai/grok-4.7'].includes(model.id)) return context;
    const account = model.headers?.['x-cindy-pi-provider-id'];
    if (model.provider !== 'xai' && !(account && model.provider === 'xai-' + account)
      && !/^https:\/\/api\.x\.ai\/v1\/?$/.test(model.baseUrl)) return context;
    let changed = false;
    const messages = context.messages.map((message: any) => {
      if (!['toolResult', 'user'].includes(message.role) || !Array.isArray(message.content)) return message;
      let replaced = false;
      const content = message.content.map((block: any) => {
        if (block?.type !== 'image' || block.mimeType !== 'image/png' || typeof block.data !== 'string') return block;
        const header = Buffer.from(block.data.slice(0, 32), 'base64');
        if (header.length !== 24 || header.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') return block;
        const width = header.readUInt32BE(16);
        const height = header.readUInt32BE(20);
        if (!width || !height || width * height >= 512) return block;
        replaced = true;
        changed = true;
        return { type: 'text', text: '[PNG omitted: ' + width + ' × ' + height + ' pixels, below the 512-pixel minimum for Grok 4.7.]' };
      });
      return replaced ? { ...message, content } : message;
    });
    return changed ? { ...context, messages } : context;
  }
  async function missingReasoningId(response: Response): Promise<string | undefined> {
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) return;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      reader = response.clone().body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let bytes = 0;
      let text = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 16 * 1024) return;
        text += decoder.decode(value, { stream: true });
      }
      const body = JSON.parse(text + decoder.decode());
      const error = body?.error ?? body;
      if (typeof error?.message !== 'string') return;
      const match = /^Item with id '(rs_[a-z0-9_-]+)' not found(?:\.(?:\s+(Items are not persisted when \x60store\x60 is set to false\.))?)?$/i.exec(error.message.trim());
      const genericType = error.type == null || ['error', 'invalid_request_error', 'not_found_error', 'item_not_found'].includes(error.type);
      if (match && (error.code === 'item_not_found' || (error.code == null && genericType && match[2]))) return match[1];
    } catch {
      return;
    } finally {
      void reader?.cancel().catch(() => {});
    }
  }
  function withMissingReasoningRecovery(options: any, routeSignal: AbortSignal) {
    const fetchRequest: typeof fetch = options?.fetch ?? globalThis.fetch;
    let attempted = false;
    let accepted = false;
    return { ...options, fetch: async (url: string | URL, init?: RequestInit) => {
      const response = await fetchRequest(url, init);
      accepted ||= response.ok;
      if (accepted || attempted || response.status !== 404 || response.redirected || init?.method !== 'POST'
        || typeof init.body !== 'string' || !init.signal || routeSignal.aborted || init.signal.aborted
        || !/\/responses(?:\?[^#]*)?$/.test(String(url)) || (response.url && response.url !== String(url))) return response;
      let body: any;
      try { body = JSON.parse(init.body); } catch { return response; }
      if (body?.store !== false || !Array.isArray(body.input)) return response;
      let currentResponse = response;
      let currentInput: any[] = body.input;
      let retried = false;
      for (;;) {
        if (accepted || routeSignal.aborted || init.signal.aborted) break;
        const id = await missingReasoningId(currentResponse);
        if (!id || accepted || routeSignal.aborted || init.signal.aborted) break;
        const matches = currentInput.filter((item: any) => item?.type === 'reasoning' && item.id === id);
        if (matches.length !== 1 || (matches[0].encrypted_content != null && matches[0].encrypted_content !== '')) break;
        // A second rejected item confirms that unsealed reasoning entries from
        // this long stateless history are unusable; drop the rest together
        // instead of one round trip per stale entry.
        const removedItems = retried
          ? new Set(currentInput.filter((item: any) => item?.type === 'reasoning'
            && (item.encrypted_content == null || item.encrypted_content === '')))
          : new Set([matches[0]]);
        const nextInput = currentInput.filter((item: any) => !removedItems.has(item));
        const headers = new Headers(init.headers);
        headers.delete('content-length');
        const routeCancellation = new AbortController();
        const abortOnRouteChange = () => routeCancellation.abort(routeSignal.reason);
        routeSignal.addEventListener('abort', abortOnRouteChange, { once: true });
        const signal = AbortSignal.any([routeCancellation.signal, init.signal]);
        attempted = true;
        if (retried && currentResponse !== response) void currentResponse.body?.cancel().catch(() => {});
        retried = true;
        let retry: Response | undefined;
        try {
          retry = await fetchRequest(url, { ...init, signal, headers, redirect: 'error',
            body: JSON.stringify({ ...body, input: nextInput }) });
        } catch { }
        finally {
          routeSignal.removeEventListener('abort', abortOnRouteChange);
        }
        if (retry?.ok && !signal.aborted && !retry.redirected && (!retry.url || retry.url === String(url))) {
          accepted = true;
          void response.body?.cancel().catch(() => {});
          if (currentResponse !== response) void currentResponse.body?.cancel().catch(() => {});
          return retry;
        }
        if (!retry || signal.aborted || routeSignal.aborted || init.signal.aborted
          || retry.status !== 404 || retry.redirected || (retry.url && retry.url !== String(url))) {
          if (currentResponse !== response) void currentResponse.body?.cancel().catch(() => {});
          void retry?.body?.cancel().catch(() => {});
          break;
        }
        currentResponse = retry;
        currentInput = nextInput;
      }
      if (!retried) return response;
      if (currentResponse !== response) void currentResponse.body?.cancel().catch(() => {});
      if (response.headers.get('x-should-retry') === 'true') {
        const terminalHeaders = new Headers(response.headers);
        terminalHeaders.set('x-should-retry', 'false');
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers: terminalHeaders });
      }
      return response;
    } };
  }
  function responsesOptions(model: any, options: any, routeSignal?: AbortSignal) {
    if (model.api !== 'openai-responses') return options;
    const functionCalls = new Set<unknown>();
    const transportOptions = routeSignal ? withMissingReasoningRecovery(options, routeSignal) : options;
    return { ...transportOptions, onProviderStreamEvent: async (event: any, requestModel: any) => {
      // Pi awaits this native hook before normalizing the event. Diagnose the
      // actual field here, without guessing from an unrelated parser TypeError
      // or repairing arguments that could then execute a different tool call.
      if (event?.type === 'response.output_item.added') {
        if (event.item?.type === 'function_call') functionCalls.add(event.output_index);
        else if (['message', 'reasoning', 'custom_tool_call'].includes(event.item?.type)) functionCalls.delete(event.output_index);
      }
      if (event?.type === 'response.function_call_arguments.done'
        && functionCalls.has(event.output_index) && typeof event.arguments !== 'string') {
        throw new Error('Invalid OpenAI Responses event response.function_call_arguments.done: arguments must be a string');
      }
      if (event?.type === 'response.output_item.done') functionCalls.delete(event.output_index);
      await options?.onProviderStreamEvent?.(event, requestModel);
    } };
  }
  function registerAliases(models: any[], currentAliases: CindyAdapterAlias[], ctx: any) {
    if (!apis) throw new Error('Native provider adapter is unavailable');
    const { lazyStream, envApiKeyAuth, getApiProvider } = apis;
    for (const alias of currentAliases) {
      const providerModels = models.filter((model: any) => model.provider === alias.id
        && (!alias.models || alias.models.some(allowed => allowed.id === model.id)));
      if (providerModels.length === 0 && !alias.models) continue;
      const stream = (model: any, context: any, options: any, simple: boolean,
        routeSignal = responsesRoute(model)) => lazyStream(model, async () => {
        if (alias.models || alias.remoteProviderId) {
          const grant = alias.models ? alias.models.find(allowed => allowed.id === model.id)?.grant : model.id;
          if (!grant || !CINDY_HOSTED || (CINDY_HOSTED.guest && !alias.models)) throw new Error('The model is not authorized for this remote task');
          const signal = options?.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000);
          const response = await fetch(CINDY_HOSTED.url + '/cindy/model-access', {
            method: 'POST', headers: { Authorization: 'Bearer ' + CINDY_HOSTED.token, 'content-type': 'application/json' },
            body: JSON.stringify({ model: grant, ...(alias.remoteProviderId ? { providerId: alias.remoteProviderId } : {}) }), signal,
          });
          const decision = response.ok ? await response.json() : null;
          if (decision?.allowed !== true) {
            if (decision?.code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED')
              throw new Error('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.');
            if (decision?.code === 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED')
              throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] This model has reached your shared-provider model limit.');
            throw new Error('The model is not authorized for this remote task');
          }
        }
        const api = getApiProvider(model.api);
        if (!api) throw new Error('The selected native provider API is unavailable');
        const nativeModel = { ...model, provider: alias.provider };
        const nativeContext = grokImageContext(nativeModel, { ...context, messages: context.messages.map((message: any) =>
          message.role === 'assistant' && message.provider === alias.id
            ? { ...message, provider: alias.provider } : message) });
        const token = typeof options?.apiKey === 'string' ? options.apiKey.trim() : '';
        const placeholderKey = !token || ['pi-native-keyless', 'cindy-pi-provider-auth-placeholder', 'cindy-local-provider'].includes(token);
        const gatewayKey = token && !placeholderKey
          ? 'Bearer ' + token : options?.headers?.['cf-aig-authorization'];
        let nativeOptions = alias.provider === 'cloudflare-ai-gateway'
          ? { ...options, apiKey: undefined, headers: { ...options?.headers,
              ...(gatewayKey ? { 'cf-aig-authorization': gatewayKey } : {}),
              Authorization: null, 'x-api-key': null } }
          : options;
        if (alias.cachedCodex && model.api === 'openai-codex-responses') {
          nativeOptions = { ...nativeOptions, transport: 'websocket-cached',
            onPayload: async (payload: any, requestModel: any) => {
              const next = await options?.onPayload?.(payload, requestModel);
              const body = next === undefined ? payload : next;
              return typeof body?.model === 'string' && body.model.endsWith('[1m]')
                ? { ...body, model: body.model.slice(0, -4) } : body;
            },
          };
        }
        const invoke = (requestOptions: any) => simple
          ? api.streamSimple(nativeModel, nativeContext, responsesOptions(nativeModel, requestOptions, routeSignal))
          : api.stream(nativeModel, nativeContext, responsesOptions(nativeModel, requestOptions, routeSignal));
        const budget = cacheRecovery?.imageBudget?.(model);
        const send = budget === undefined ? invoke : (next: any) => streamWithImageLimit(budget, next, invoke);
        const events = cacheRecovery ? cacheRecovery.wrap(model, nativeOptions, send, nativeModel.provider) : send(nativeOptions);
        return (async function* () {
          for await (const event of events) yield { ...event,
            ...(event.partial ? { partial: { ...event.partial, provider: alias.id } } : {}),
            ...(event.message ? { message: { ...event.message, provider: alias.id } } : {}),
            ...(event.error ? { error: cindyAdapterError(event.error, alias) } : {}),
          };
        })();
      });
      pi.registerProvider({ id: alias.id, name: alias.name,
        // Pi's native Provider contract requires auth even when Cindy's proxy handles OAuth.
        auth: alias.keyEnv ? { apiKey: envApiKeyAuth('API key', [alias.keyEnv]) } : {},
        getModels: () => providerModels,
        stream: (model: any, context: any, options: any) => stream(model, context, options, false),
        streamSimple: (model: any, context: any, options: any) => stream(model, context, options, true),
      });
      registered.add(alias.id);
    }
  }
  function observeResponsesRequest(model: any, options: any, invoke: (next: any) => any, ctx: any) {
    const token = process.env.CINDY_PI_TURN_TOOL_POLICY;
    if (!token || CINDY_HOSTED || process.env.CINDY_PI_REVIEW_ONLY === '1' || model.api !== 'openai-responses'
      || !/^https:\/\/api\.openai\.com\/v1\/?$/.test(model.baseUrl)
      || !options?.sessionId || options.sessionId !== ctx.sessionManager?.getSessionId?.()) return invoke(options);
    let fingerprint: string | undefined;
    const originalFetch = options.fetch ?? globalThis.fetch;
    const stream = invoke({ ...options, fetch: async (input: any, init: any) => {
      // Preserve the native transport and its retries. Observe the actual SDK
      // request, after all auth/header overrides, without reading either body.
      fingerprint = undefined;
      const response = await originalFetch(input, init);
      try {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        if (url !== 'https://api.openai.com/v1/responses' || response.url !== url
          || response.redirected || !response.ok || (init?.method ?? input.method) !== 'POST') return response;
        const headers = new Headers(init?.headers ?? input.headers);
        const bearer = headers.get('authorization');
        if (!bearer?.startsWith('Bearer ') || bearer.length <= 7) return response;
        const key = createHash('sha256').update(bearer.slice(7)).digest('hex');
        const project = headers.get('openai-project');
        const organization = headers.get('openai-organization');
        fingerprint = project || organization
          ? createHash('sha256').update(JSON.stringify([key, project, organization])).digest('hex') : key;
      } catch { /* An unverifiable request is not recovery evidence. */ }
      return response;
    }});
    if (typeof stream?.result !== 'function') return stream;
    void stream.result().then((message: any) => {
      if (!fingerprint || options.signal?.aborted || !completedPiResponsesMessage(message)) return;
      const proof = createHmac('sha256', token)
        .update(JSON.stringify([model.provider, model.id, message.responseId, fingerprint])).digest('hex');
      // Only an instance-bound, per-response proof crosses local stdio. The
      // host consumes it before generic extension UI or event forwarding.
      ctx.ui.notify(CINDY_PI_RESPONSES_COMPLETION_PREFIX + token + ':' + proof, 'info');
    }).catch(() => {});
    return stream;
  }
  function installCacheRequests(ctx: any) {
    // Pi 1.x exposes a registry facade, while its own requests use this runtime.
    // Wrap only the prepared request: registering a composed Provider would
    // erase config registrations and their request-time model headers.
    const registry = ctx.modelRegistry;
    const runtime = registry?.runtime;
    if (typeof runtime?.prepareRequest !== 'function'
      || typeof registry.getProvider !== 'function' || typeof registry.getRegisteredNativeProvider !== 'function') return;
    if (cacheRuntime === runtime && runtime.prepareRequest === wrappedPrepare) return;
    const prepare = runtime.prepareRequest;
    wrappedPrepare = async function(this: any, ...args: any[]) {
      const routeSignal = !registered.has(args[0]?.provider) ? responsesRoute(args[0]) : undefined;
      const prepared = await prepare.apply(this, args);
      const wrapCache = cacheRecovery?.accepts(prepared.model)
        && !aliases.some(alias => alias.id === prepared.model.provider);
      const validateResponses = prepared.model.api === 'openai-responses';
      const observeResponses = process.env.CINDY_PI_TURN_TOOL_POLICY && !CINDY_HOSTED
        && prepared.model.api === 'openai-responses'
        && /^https:\/\/api\.openai\.com\/v1\/?$/.test(prepared.model.baseUrl);
      const budget = registered.has(prepared.model.provider) ? undefined : cacheRecovery?.imageBudget?.(prepared.model);
      if (!wrapCache && !observeResponses && !validateResponses && budget === undefined) return prepared;
      const original = prepared.provider;
      if (typeof original?.stream !== 'function' || typeof original.streamSimple !== 'function') return prepared;
      const provider = new Proxy({}, { get(_target, property) {
        if (property === 'stream' || property === 'streamSimple') {
          return (model: any, context: any, options: any) => {
            const invoke = (next: any) => original[property].call(original, model, grokImageContext(model, context),
              responsesOptions(model, next, routeSignal));
            const request = (next: any) => observeResponses ? observeResponsesRequest(model, next, invoke, ctx) : invoke(next);
            const send = budget === undefined ? request : (next: any) => streamWithImageLimit(budget, next, request);
            return wrapCache || budget !== undefined ? apis!.lazyStream(model, async () =>
              wrapCache ? cacheRecovery.wrap(model, options, send, original.id) : send(options)) : request(options);
          };
        }
        const value = Reflect.get(original, property, original);
        return typeof value === 'function' ? value.bind(original) : value;
      } });
      return { ...prepared, provider };
    };
    runtime.prepareRequest = wrappedPrepare;
    cacheRuntime = runtime;
    cacheRecovery?.ownRegistry(registry);
  }
  if (aliases.length) await loadApis();
  pi.on('session_start', async (_event: any, ctx: any) => {
    const models = ctx.modelRegistry.getAll();
    if (aliases.length || models.some((model: any) => cacheRecovery?.accepts(model)
      || cacheRecovery?.imageBudget?.(model) !== undefined || model.api === 'openai-responses')) {
      if (!apis) await loadApis();
      registerAliases(models, aliases, ctx);
      installCacheRequests(ctx);
    }
  });
  return {
    async refresh(snapshot: CindyProviderRefreshSnapshot, ctx: any, secretEnvNames: Set<string>) {
      invalidateRequestRoute();
      if (snapshot.aliases.length) await loadApis();
      // The host supplies the entire current dynamic-key snapshot, so deleted
      // provider/header keys disappear from both Pi and future bash children.
      for (const name of Object.keys(process.env)) {
        if (cindyRefreshEnvAllowed(name) && !Object.hasOwn(snapshot.env, name)) {
          delete process.env[name];
          secretEnvNames.delete(name);
        }
      }
      for (const [name, value] of Object.entries(snapshot.env)) {
        process.env[name] = value;
        secretEnvNames.add(name);
      }
      for (const id of registered) pi.unregisterProvider(id);
      registered.clear();
      const result = await ctx.modelRegistry.refresh({ allowNetwork: false });
      if (result?.aborted || result?.errors?.size) throw new Error('Native provider catalog refresh failed');
      aliases = snapshot.aliases;
      cacheRecovery?.refreshRules?.();
      if (aliases.length || cacheRecovery) {
        await loadApis();
        registerAliases(ctx.modelRegistry.getAll(), aliases, ctx);
      }
      // Registering providers schedules an internal refresh in Pi. Await one
      // public refresh so the receipt reflects the final provider snapshot.
      const final = await ctx.modelRegistry.refresh({ allowNetwork: false });
      if (final?.aborted || final?.errors?.size) throw new Error('Native provider adapter refresh failed');
      process.env.CINDY_PI_NATIVE_PROVIDER_ADAPTERS = JSON.stringify(aliases);
      process.env.CINDY_PI_SECRET_ENV_NAMES = JSON.stringify([...secretEnvNames]);
      installCacheRequests(ctx);
    },
  };
}
`;
