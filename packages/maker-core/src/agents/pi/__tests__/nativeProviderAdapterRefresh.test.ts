import { createHash, createHmac } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { completedPiResponsesMessage } from '../responses-completion.js';
import { CINDY_BRIDGE_EXTENSION_SOURCE, CINDY_PI_RESPONSES_COMPLETION_PREFIX } from '../cindy-bridge-source.js';
import { nativeProviderAdapterAliases, PI_NATIVE_PROVIDER_ADAPTER_SOURCE } from '../native-provider-adapter-source.js';
import { piRetryBranch } from '../session-tree.js';

type RegisteredProvider = { id: string; auth: { apiKey?: unknown; oauth?: unknown }; getModels: () => unknown[]; filterModels?: () => unknown;
  streamSimple(model: unknown, context: unknown, options: unknown): Promise<unknown> | AsyncIterable<unknown> };

type Alias = { id: string; name: string; provider: string; keyEnv?: string; remoteProviderId?: string; models?: Array<{ id: string; grant: string }> };

function loadAdapter(initialAliases: Alias[] = [], network?: { fetch: unknown; stream: RegisteredProvider['streamSimple']; guest?: boolean; local?: boolean }) {
  const env: Record<string, string> = {
    CINDY_PI_NATIVE_PROVIDER_ADAPTERS: JSON.stringify(initialAliases),
    CINDY_PI_KEY_OLD: 'old-secret',
    CINDY_PI_OPENAI_PROXY_KEY: 'old-proxy-secret',
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const providers = new Map<string, RegisteredProvider>();
  const actions: string[] = [];
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => void) { handlers.set(name, handler); },
    registerProvider(provider: RegisteredProvider) {
      void provider.auth.oauth;
      void provider.auth.apiKey;
      actions.push(`register:${provider.id}`);
      providers.set(provider.id, provider);
    },
    unregisterProvider(id: string) { actions.push(`unregister:${id}`); providers.delete(id); },
  };
  let models: Array<{ provider: string; id: string }> = initialAliases.flatMap((alias) => alias.models
    ? ['allowed', 'denied'].map(id => ({ provider: alias.id, id })) : [{ provider: alias.id, id: 'old' }]);
  let nextModels = models;
  const ctx = {
    ui: { notify: vi.fn() },
    sessionManager: { getSessionId: () => 'native-session' },
    modelRegistry: {
      runtime: { async prepareRequest(model: any, options: any) { return { model, options, provider: ctx.modelRegistry.getProvider(model.provider) }; } },
      getAll: () => models,
      getRegisteredNativeProvider: (id: string) => providers.get(id),
      getProvider: (id: string) => providers.get(id) ?? ({ id, name: id, auth: { apiKey: 'preserved-auth' },
        getModels: () => models.filter(model => model.provider === id),
        filterModels: () => [], stream: network?.stream, streamSimple: network?.stream ?? (async function* () {}) }),
      async refresh(options: { allowNetwork?: boolean }) {
        expect(options).toEqual({ allowNetwork: false });
        actions.push('refresh');
        models = nextModels;
        return { aborted: false, errors: new Map() };
      },
    },
  };
  const source = PI_NATIVE_PROVIDER_ADAPTER_SOURCE.replaceAll('import(', '__loadPiAi(');
  const compiled = ts.transpileModule(source + '\n(globalThis as any).adapter = { parseCindyProviderRefreshSnapshot, registerCindyNativeProviderAdapters };', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const sandbox: Record<string, unknown> = {
    process: { env },
    CINDY_HOSTED: network?.local ? null : { guest: network?.guest ?? true, url: 'http://127.0.0.1:9', token: 'run-token' },
    CINDY_PI_RESPONSES_COMPLETION_PREFIX, completedPiResponsesMessage, createHash, createHmac, Headers, Response, URL,
    fetch: network?.fetch, AbortController, AbortSignal, TextDecoder,
    __loadPiAi: async (name: string) => name.endsWith('/compat')
      ? { getApiProvider: () => network ? { stream: network.stream, streamSimple: network.stream } : undefined }
      : { lazyStream: network ? (_model: unknown, factory: () => unknown) => factory() : () => undefined,
        envApiKeyAuth: (label: string, envVars: string[]) => ({ label, envVars }) },
  };
  runInNewContext(compiled, sandbox);
  const adapter = sandbox.adapter as {
    parseCindyProviderRefreshSnapshot: (raw: unknown, nonce: string) => {
      nonce: string; env: Record<string, string>; aliases: Alias[];
    } | undefined;
    registerCindyNativeProviderAdapters: (pi: unknown, cacheRecovery?: unknown) => Promise<{
      refresh: (snapshot: { nonce: string; env: Record<string, string>; aliases: Alias[] }, ctx: unknown, secrets: Set<string>) => Promise<void>;
    }>;
  };
  return { adapter, env, pi, ctx, handlers, providers, actions, setModels: (value: typeof models) => { nextModels = value; } };
}

describe('Cindy native provider refresh bridge', () => {
  const responsesModel = { provider: 'fixture', id: 'old', api: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1' };
  const responsesUrl = responsesModel.baseUrl + '/responses';
  const staleReasoning = { type: 'reasoning', id: 'rs_fixture' };
  const missingReasoning = () => Response.json({ error: {
    code: 'item_not_found', message: "Item with id 'rs_fixture' not found.",
  } }, { status: 404 });

  async function responsesTransport(fetch: typeof globalThis.fetch, alias = false, local = true) {
    let requestOptions: { fetch?: typeof globalThis.fetch } | undefined;
    const stream = (_model: unknown, _context: unknown, options: unknown) => {
      requestOptions = options as typeof requestOptions;
      return (async function* () {})();
    };
    const aliases = alias ? [{ id: 'fixture', name: 'Fixture', provider: 'openai' }] : [];
    const h = loadAdapter(aliases, { stream, fetch, local });
    h.setModels([responsesModel]);
    const controller = await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    await controller.refresh({ nonce: 'fixture', env: {}, aliases }, h.ctx, new Set());
    const prepared = await h.ctx.modelRegistry.runtime.prepareRequest(responsesModel, {});
    const events = await prepared.provider.streamSimple(responsesModel, { messages: [] }, {});
    for await (const _event of events as AsyncIterable<unknown>) { }
    return { ...h, fetch: requestOptions!.fetch!,
      refreshRoute: () => controller.refresh({ nonce: 'fixture', env: {}, aliases }, h.ctx, new Set()) };
  }

  it.each([false, true])('recovers the missing stateless reasoning item in device-hosted sessions (alias=%s)', async alias => {
    const wireFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(missingReasoning())
      .mockResolvedValueOnce(new Response('ok'));
    const transport = await responsesTransport(wireFetch, alias, false);
    expect(transport.fetch).toEqual(expect.any(Function));
    const retained = [{ type: 'message', role: 'user', content: 'Continue' }];
    await expect(transport.fetch(responsesUrl, { method: 'POST',
      body: JSON.stringify({ store: false, model: 'old', input: [staleReasoning, ...retained] }),
      signal: new AbortController().signal })).resolves.toMatchObject({ status: 200 });
    expect(wireFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(wireFetch.mock.calls[1]?.[1]?.body))).toEqual({ store: false, model: 'old', input: retained });
  });

  it.each([
    [false, missingReasoning],
    [true, missingReasoning],
    [false, () => Response.json({ error: {
      message: "Item with id 'rs_fixture' not found. Items are not persisted when `store` is set to false.",
    } }, { status: 404 })],
    [false, () => Response.json({ error: {
      type: 'invalid_request_error', message: "Item with id 'rs_fixture' not found. Items are not persisted when `store` is set to false.",
    } }, { status: 404 })],
  ] as const)('retries one stateless request with only the named reasoning removed (alias=%s)', async (alias, response) => {
    const wireFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response('ok'));
    const transport = await responsesTransport(wireFetch, alias);
    const retained = [
      { type: 'reasoning', id: 'rs_other' },
      { type: 'reasoning', id: 'rs_sealed', encrypted_content: 'fixture-ciphertext' },
      { type: 'message', role: 'user', content: 'Completed collaboration report' },
      { type: 'function_call', name: 'lookup', call_id: 'call_completed' },
      { type: 'function_call_output', call_id: 'call_completed', output: 'fixture result' },
    ];
    const body = JSON.stringify({ store: false, model: 'old', input: [staleReasoning, ...retained] });
    await expect(transport.fetch(responsesUrl, { method: 'POST', body, signal: new AbortController().signal,
      headers: { 'x-fixture-route': 'fixed' } })).resolves.toMatchObject({ status: 200 });
    expect(wireFetch).toHaveBeenCalledTimes(2);
    expect(wireFetch.mock.calls[0]?.[1]?.body).toBe(body);
    expect(wireFetch.mock.calls[1]?.[0]).toBe(responsesUrl);
    expect(new Headers(wireFetch.mock.calls[1]?.[1]?.headers).get('x-fixture-route')).toBe('fixed');
    expect(JSON.parse(String(wireFetch.mock.calls[1]?.[1]?.body))).toEqual({ store: false, model: 'old', input: retained });
  });

  it('recovers multiple stateless reasoning items the provider rejects one at a time', async () => {
    const missing = (id: string, withCode = true) => Response.json({ error: {
      ...(withCode ? { code: 'item_not_found' } : {}),
      message: `Item with id '${id}' not found.` + (withCode ? '' : ' Items are not persisted when `store` is set to false.'),
    } }, { status: 404 });
    const wireFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(missing('rs_first'))
      .mockResolvedValueOnce(missing('rs_second', false))
      .mockResolvedValueOnce(new Response('ok'));
    const transport = await responsesTransport(wireFetch);
    const first = { type: 'reasoning', id: 'rs_first' };
    const second = { type: 'reasoning', id: 'rs_second', summary: [{ type: 'summary_text', text: 'older plan' }] };
    const sealed = { type: 'reasoning', id: 'rs_sealed', encrypted_content: 'fixture-ciphertext' };
    const retained = [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Earlier reply' }] },
      { type: 'function_call', id: 'fc_completed', call_id: 'call_completed', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_completed', output: 'fixture result' },
      { type: 'message', role: 'user', content: 'Continue with the collaboration report' },
    ];
    const input = [first, retained[0], second, sealed, ...retained.slice(1)];
    const expected = (removed: Set<unknown>) => input.filter(item => !removed.has(item));
    await expect(transport.fetch(responsesUrl, { method: 'POST',
      body: JSON.stringify({ store: false, model: 'old', input }), signal: new AbortController().signal,
      headers: { 'x-fixture-route': 'fixed' } })).resolves.toMatchObject({ status: 200 });
    expect(wireFetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(wireFetch.mock.calls[1]?.[1]?.body)).input).toEqual(expected(new Set([first])));
    expect(JSON.parse(String(wireFetch.mock.calls[2]?.[1]?.body)).input).toEqual(expected(new Set([first, second])));
    expect(new Headers(wireFetch.mock.calls[2]?.[1]?.headers).get('x-fixture-route')).toBe('fixed');
  });

  it('bounds recovery of a long stateless history to two retries regardless of stale reasoning count', async () => {
    const stale = Array.from({ length: 24 }, (_, index) => ({
      type: 'reasoning', id: 'rs_stale_' + index, summary: [{ type: 'summary_text', text: 'old reasoning' }],
    }));
    const sealed = { type: 'reasoning', id: 'rs_sealed', encrypted_content: 'fixture-ciphertext' };
    const history: Array<Record<string, unknown>> = [];
    for (const [index, reasoning] of stale.entries()) {
      history.push(reasoning,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply ' + index }] },
        { type: 'message', role: 'user', content: 'follow up ' + index });
    }
    const sealedCall = { type: 'function_call', id: 'fc_sealed', call_id: 'call_sealed', name: 'lookup', arguments: '{}' };
    const sealedOutput = { type: 'function_call_output', call_id: 'call_sealed', output: 'ok' };
    history.push(sealed, sealedCall, sealedOutput, { type: 'message', role: 'user', content: 'latest request' });
    const rejectFirstStale = (body: string) => {
      const input = JSON.parse(body).input as Array<{ type?: string; id?: string }>;
      const missing = input.find(item => item?.type === 'reasoning' && item.id?.startsWith('rs_stale_'));
      return missing
        ? Response.json({ error: { code: 'item_not_found',
          message: `Item with id '${missing.id}' not found. Items are not persisted when \`store\` is set to false.` } }, { status: 404 })
        : new Response('ok');
    };
    const wireFetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => rejectFirstStale(String(init?.body)));
    const transport = await responsesTransport(wireFetch);
    await expect(transport.fetch(responsesUrl, { method: 'POST',
      body: JSON.stringify({ store: false, model: 'old', input: history }),
      signal: new AbortController().signal })).resolves.toMatchObject({ status: 200 });
    expect(wireFetch).toHaveBeenCalledTimes(3);
    const finalInput = JSON.parse(String(wireFetch.mock.calls[2]?.[1]?.body)).input as Array<Record<string, unknown>>;
    expect(finalInput.filter(item => item?.type === 'reasoning')).toEqual([sealed]);
    expect(finalInput.filter(item => item?.type !== 'reasoning')).toEqual(
      history.filter(item => item.type !== 'reasoning'));
  });

  it('preserves tool-call ids and other protocol fields when removing stateless reasoning', async () => {
    const input = [
      { type: 'message', role: 'user', content: 'older request' },
      { type: 'reasoning', id: 'rs_paired' },
      { type: 'function_call', id: 'fc_paired', call_id: 'call_paired', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call_paired', output: 'fixture result' },
      { type: 'message', role: 'user', content: 'continue after worker report' },
    ];
    const wireFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'item_not_found',
        message: "Item with id 'rs_paired' not found. Items are not persisted when `store` is set to false." } }, { status: 404 }))
      .mockResolvedValueOnce(new Response('ok'));
    const transport = await responsesTransport(wireFetch);
    await expect(transport.fetch(responsesUrl, { method: 'POST',
      body: JSON.stringify({ store: false, model: 'old', input }),
      signal: new AbortController().signal })).resolves.toMatchObject({ status: 200 });
    expect(wireFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(wireFetch.mock.calls[1]?.[1]?.body)).input).toEqual([
      input[0],
      input[2],
      input[3],
      input[4],
    ]);
  });

  it.each([
    ['stateful', true, staleReasoning, missingReasoning],
    ['sealed', false, { ...staleReasoning, encrypted_content: 'fixture-ciphertext' }, missingReasoning],
    ['other item', false, { ...staleReasoning, id: 'rs_other' }, missingReasoning],
    ['route 404', false, staleReasoning, () => Response.json({ error: { code: 'route_not_found' } }, { status: 404 })],
    ['model 404', false, staleReasoning, () => Response.json({ error: {
      code: 'model_not_found', message: "Item with id 'rs_fixture' not found.",
    } }, { status: 404 })],
    ['model type 404', false, staleReasoning, () => Response.json({ error: {
      type: 'model_not_found', message: "Item with id 'rs_fixture' not found. Items are not persisted when `store` is set to false.",
    } }, { status: 404 })],
    ['route type 404', false, staleReasoning, () => Response.json({ error: {
      type: 'route_not_found', message: "Item with id 'rs_fixture' not found. Items are not persisted when `store` is set to false.",
    } }, { status: 404 })],
    ['model 400', false, staleReasoning, () => Response.json({ error: {
      code: 'model_not_found', message: "Item with id 'rs_fixture' not found. Items are not persisted when `store` is set to false.",
    } }, { status: 400 })],
    ['unnamed 404', false, staleReasoning, () => Response.json({ error: { code: 'item_not_found' } }, { status: 404 })],
    ['accepted stream', false, staleReasoning, () => new Response('data: {"type":"error"}\\n\\n', {
      headers: { 'content-type': 'text/event-stream' },
    })],
  ])('preserves the native response for %s', async (_name, store, item, response) => {
    const original = response();
    const wireFetch = vi.fn<typeof fetch>().mockResolvedValue(original);
    const transport = await responsesTransport(wireFetch);
    const body = JSON.stringify({ store, input: [item] });
    await expect(transport.fetch(responsesUrl, { method: 'POST', body, signal: new AbortController().signal })).resolves.toBe(original);
    expect(wireFetch).toHaveBeenCalledOnce();
  });

  it.each(['abort', 'model_select'])('drops a late 404 after %s', async invalidation => {
    const original = missingReasoning();
    let deliver!: (response: Response) => void;
    const wireFetch = vi.fn<typeof fetch>(() => new Promise(resolve => { deliver = resolve; }));
    const transport = await responsesTransport(wireFetch);
    const controller = new AbortController();
    const request = transport.fetch(responsesUrl, { method: 'POST', signal: controller.signal,
      body: JSON.stringify({ store: false, input: [staleReasoning] }) });
    if (invalidation === 'abort') controller.abort();
    else transport.handlers.get(invalidation)?.({}, transport.ctx);
    deliver(original);
    await expect(request).resolves.toBe(original);
    expect(wireFetch).toHaveBeenCalledOnce();
  });

  it.each(['abort', 'model_select', 'second 404'])('keeps the original rejection when the retry ends with %s', async outcome => {
    const original = missingReasoning();
    let retryStarted!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>(resolve => { retryStarted = resolve; });
    let deliver!: (response: Response) => void;
    const wireFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(original).mockImplementationOnce((_url, init) =>
      new Promise(resolve => { deliver = resolve; retryStarted(init!.signal!); }));
    const transport = await responsesTransport(wireFetch);
    const controller = new AbortController();
    const request = transport.fetch(responsesUrl, { method: 'POST', signal: controller.signal,
      body: JSON.stringify({ store: false, input: [staleReasoning] }) });
    const retrySignal = await started;
    if (outcome === 'abort') controller.abort();
    if (outcome === 'model_select') transport.handlers.get(outcome)?.({}, transport.ctx);
    expect(retrySignal.aborted).toBe(outcome !== 'second 404');
    deliver(outcome === 'second 404' ? missingReasoning() : new Response('late success'));
    await expect(request).resolves.toBe(original);
    expect(wireFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['model_select', 'provider refresh'])('keeps the accepted recovery tied to turn cancellation after %s', async invalidation => {
    const retry = new Response('accepted recovery');
    const wireFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(missingReasoning()).mockResolvedValueOnce(retry);
    const transport = await responsesTransport(wireFetch);
    const controller = new AbortController();
    const response = await transport.fetch(responsesUrl, { method: 'POST', signal: controller.signal,
      body: JSON.stringify({ store: false, input: [staleReasoning] }) });
    expect(response).toBe(retry);
    const retrySignal = wireFetch.mock.calls[1]?.[1]?.signal;
    if (invalidation === 'provider refresh') await transport.refreshRoute();
    else transport.handlers.get(invalidation)!({}, transport.ctx);
    expect(retrySignal?.aborted).toBe(false);
    controller.abort();
    expect(retrySignal?.aborted).toBe(true);
    expect(wireFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['item_not_found', null])('preserves a rejection naming two missing reasoning items (code=%s)', async code => {
    const second = { type: 'reasoning', id: 'rs_other' };
    const original = Response.json({ error: { code,
      message: "Item with id 'rs_fixture' not found. Items are not persisted when `store` is set to false. Item with id 'rs_other' not found.",
    } }, { status: 404 });
    const wireFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(original).mockResolvedValueOnce(new Response('unexpected replay'));
    const transport = await responsesTransport(wireFetch);
    await expect(transport.fetch(responsesUrl, { method: 'POST', signal: new AbortController().signal,
      body: JSON.stringify({ store: false, input: [staleReasoning, second] }) })).resolves.toBe(original);
    expect(wireFetch).toHaveBeenCalledOnce();
  });

  it('makes the original 404 terminal when it asks the SDK to retry and recovery fails', async () => {
    const original = new Response(missingReasoning().body, { status: 404, headers: {
      'content-type': 'application/json', 'x-should-retry': 'true',
    } });
    const wireFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(original).mockResolvedValueOnce(new Response(null, { status: 502 }));
    const transport = await responsesTransport(wireFetch);
    const response = await transport.fetch(responsesUrl, { method: 'POST', signal: new AbortController().signal,
      body: JSON.stringify({ store: false, input: [staleReasoning] }) });
    expect(response.status).toBe(404);
    expect(response.headers.get('x-should-retry')).toBe('false');
    await expect(response.json()).resolves.toEqual(await missingReasoning().json());
    expect(wireFetch).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('validates Responses arguments in the native stream (alias=%s)', async alias => {
    const model = { provider: 'fixture', id: 'old', api: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1' };
    let requestOptions: any;
    const stream = (_model: unknown, _context: unknown, options: unknown) => {
      requestOptions = options;
      return (async function* () {})();
    };
    const h = loadAdapter(alias ? [{ id: 'fixture', name: 'Fixture', provider: 'openai' }] : [],
      { stream, fetch: vi.fn(), local: true });
    h.setModels([model]);
    const adapter = await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    await adapter.refresh({ nonce: 'initial', env: {}, aliases: alias
      ? [{ id: 'fixture', name: 'Fixture', provider: 'openai' }] : [] }, h.ctx, new Set());
    await h.handlers.get('session_start')!({}, h.ctx);
    const observed = vi.fn();
    const prepared = await h.ctx.modelRegistry.runtime.prepareRequest(model, {});
    const events = await prepared.provider.streamSimple(model, { messages: [] }, { onProviderStreamEvent: observed });
    for await (const _event of events as AsyncIterable<unknown>) { }
    const event = { type: 'response.function_call_arguments.done', output_index: 0 };
    await requestOptions.onProviderStreamEvent(event, model);
    await requestOptions.onProviderStreamEvent({ type: 'response.output_item.added', output_index: 0,
      item: { type: 'custom_tool_call' } }, model);
    await requestOptions.onProviderStreamEvent(event, model);
    await requestOptions.onProviderStreamEvent({ type: 'response.output_item.added', output_index: 0,
      item: { type: 'function_call' } }, model);
    for (const argumentsValue of [undefined, null, 1, {}]) {
      await expect(requestOptions.onProviderStreamEvent({ ...event, arguments: argumentsValue }, model))
        .rejects.toThrow('response.function_call_arguments.done: arguments must be a string');
    }
    for (const argumentsValue of ['', '{}', '{"path":"sample.txt"}']) {
      const valid = { ...event, arguments: argumentsValue };
      await requestOptions.onProviderStreamEvent(valid, model);
      expect(observed).toHaveBeenLastCalledWith(valid, model);
    }
    const unrelated = new TypeError('unrelated parser error');
    observed.mockRejectedValueOnce(unrelated);
    await expect(requestOptions.onProviderStreamEvent({ type: 'response.output_text.delta', delta: 'ok' }, model))
      .rejects.toBe(unrelated);
    expect(observed).toHaveBeenCalledTimes(8);
  });

  it('attests the native Responses request credential and only a real completed generation', async () => {
    const official = 'https://api.openai.com/v1/responses';
    const model = { provider: 'fixture', id: 'wire', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' };
    const completed = { role: 'assistant', api: model.api, stopReason: 'stop', rawStopReason: 'completed',
      responseId: 'resp_unit', usage: { output: 1 }, content: [{ type: 'text', text: 'done' }] };
    let message: unknown = completed;
    let responseUrl = official;
    const transport = vi.fn(async () => ({ url: responseUrl, ok: true, redirected: false }));
    const preparedStream = (_model: unknown, _context: unknown, options: any) => {
      const done = options.fetch(official, { method: 'POST', headers: {
        authorization: 'Bearer actual-test-key', 'openai-project': 'fixture-project',
      } }).then(() => message);
      return { result: () => done, async *[Symbol.asyncIterator]() {} };
    };
    const h = loadAdapter([], { stream: preparedStream, fetch: transport, local: true });
    h.env.CINDY_PI_TURN_TOOL_POLICY = 'instance';
    h.setModels([model]);
    await h.ctx.modelRegistry.refresh({ allowNetwork: false });
    await h.adapter.registerCindyNativeProviderAdapters(h.pi, {
      accepts: () => false,
      ownRegistry: vi.fn(),
    });
    await h.handlers.get('session_start')!({}, h.ctx);
    const dispatch = async (sessionId = 'native-session') => {
      const prepared = await h.ctx.modelRegistry.runtime.prepareRequest(model, { sessionId,
        apiKey: 'configured-but-overridden', fetch: transport });
      const result = prepared.provider.streamSimple(prepared.model, { messages: [] }, prepared.options) as AsyncIterable<unknown> & {
        result(): Promise<unknown>;
      };
      await result.result();
    };
    await dispatch();
    const key = createHash('sha256').update('actual-test-key').digest('hex');
    const scope = createHash('sha256').update(JSON.stringify([key, 'fixture-project', null])).digest('hex');
    const proof = createHmac('sha256', 'instance').update(JSON.stringify(['fixture', 'wire', 'resp_unit', scope])).digest('hex');
    expect(h.ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(CINDY_PI_RESPONSES_COMPLETION_PREFIX + 'instance:' + proof, 'info');
    h.ctx.ui.notify.mockClear();
    for (const [negative, endpoint, sessionId] of [
      [{ ...completed, rawStopReason: 'incomplete.max_output_tokens' }, official, 'native-session'],
      [{ ...completed, content: [] }, official, 'native-session'],
      [{ ...completed, stopReason: 'aborted' }, official, 'native-session'],
      [completed, 'https://example.invalid/v1/responses', 'native-session'],
      [completed, official, 'another-native-session'],
    ] as const) {
      message = negative;
      responseUrl = endpoint;
      await dispatch(sessionId);
      expect(h.ctx.ui.notify).not.toHaveBeenCalled();
    }
  });

  it('wraps only managed cache routes and keeps the native serializer and payload hook', async () => {
    const stream = vi.fn(async function* () {});
    const h = loadAdapter([], { fetch: vi.fn(), stream });
    h.setModels([{ provider: 'managed', id: 'wire' }, { provider: 'extension-owned', id: 'other' }]);
    await h.ctx.modelRegistry.refresh({ allowNetwork: false });
    const wrap = vi.fn((model, options, invoke) => invoke(options));
    await h.adapter.registerCindyNativeProviderAdapters(h.pi, { accepts: (model: any) => model.provider === 'managed', wrap, ownRegistry: vi.fn() });
    await h.handlers.get('session_start')!({}, h.ctx);
    expect([...h.providers.keys()]).toEqual([]);
    const model = { provider: 'managed', id: 'wire', api: 'openai-responses' };
    const options = { apiKey: 'fixture-key', onPayload: vi.fn() };
    const prepared = await h.ctx.modelRegistry.runtime.prepareRequest(model, options);
    expect(prepared.provider.auth).toEqual({ apiKey: 'preserved-auth' });
    await prepared.provider.streamSimple(prepared.model, { messages: [] }, prepared.options);
    expect(wrap).toHaveBeenCalledWith(model, options, expect.any(Function), 'managed');
    expect(stream).toHaveBeenCalledWith(model, { messages: [] }, {
      ...options, fetch: expect.any(Function), onProviderStreamEvent: expect.any(Function),
    });
  });
  it.each(['original', 'newer', 'removed'])('preserves extension provider ownership across catalog refresh: %s', async owner => {
    const fallbackStream = vi.fn(async function* () {});
    const h = loadAdapter([], { fetch: vi.fn(), stream: fallbackStream });
    const models = [{ provider: 'managed', id: 'wire' }];
    h.setModels(models);
    await h.ctx.modelRegistry.refresh({ allowNetwork: false });
    const provider = (name: string) => ({ id: 'managed', name, auth: { apiKey: name },
      getModels: () => models, filterModels: vi.fn(),
      stream: vi.fn(async function* () {}), streamSimple: vi.fn(async function* () {}) });
    const original = provider('original-extension');
    const replacement = provider('newer-extension');
    h.pi.registerProvider(original);
    const adapter = await h.adapter.registerCindyNativeProviderAdapters(h.pi, { accepts: () => true, ownRegistry: vi.fn(),
      wrap: (_model: unknown, options: unknown, invoke: any) => invoke(options) });
    await h.handlers.get('session_start')!({}, h.ctx);
    if (owner === 'newer') h.pi.registerProvider(replacement);
    if (owner === 'removed') h.pi.unregisterProvider('managed');
    await adapter.refresh({ nonce: 'refresh', env: {}, aliases: [] }, h.ctx, new Set());
    const current = (await h.ctx.modelRegistry.runtime.prepareRequest({ provider: 'managed', id: 'wire', api: 'openai-responses' }, {})).provider;
    if (owner === 'removed') {
      expect(current.auth).toEqual({ apiKey: 'preserved-auth' });
      expect(original.streamSimple).not.toHaveBeenCalled();
      return;
    }
    const expected = owner === 'newer' ? replacement : original;
    expect(current.auth).toBe(expected.auth);
    current.filterModels!();
    expect(expected.filterModels).toHaveBeenCalledOnce();
    await current.streamSimple({ provider: 'managed', id: 'wire', api: 'openai-responses' }, { messages: [] }, {});
    expect(expected.streamSimple).toHaveBeenCalledOnce();
    expect(fallbackStream).not.toHaveBeenCalled();
  });
  it.each(['getProvider', 'getRegisteredNativeProvider'])('leaves an older runtime provider intact without %s', async missing => {
    const h = loadAdapter();
    h.setModels([{ provider: 'managed', id: 'wire' }]);
    await h.ctx.modelRegistry.refresh({ allowNetwork: false });
    (h.ctx.modelRegistry as any)[missing] = undefined;
    await h.adapter.registerCindyNativeProviderAdapters(h.pi, { accepts: () => true, ownRegistry: vi.fn() });
    await h.handlers.get('session_start')!({}, h.ctx);
    expect(h.providers.size).toBe(0);
  });
  it.each([undefined, 'native'] as const)('checks owner native streams with adapter=%s at startup and after refresh', async adapterProvider => {
    const aliases = nativeProviderAdapterAliases([{ id: 'runtime', sourceProviderId: 'catalog-provider',
      name: 'BYOM', adapterProvider, models: [{ id: 'old' }],
    }], undefined, true);
    let allowed = true;
    const fetchGrant = vi.fn(async () => ({ ok: true, json: async () => ({ allowed }) }));
    const stream = vi.fn(async function* () {});
    const h = loadAdapter(aliases, { fetch: fetchGrant, stream, guest: false });
    const adapter = await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    h.handlers.get('session_start')!({}, h.ctx);
    expect(h.providers.has('runtime')).toBe(true);
    const request = () => h.providers.get('runtime')!.streamSimple({ provider: 'runtime', id: 'old', api: 'openai-responses' }, { messages: [] }, {});
    await request();
    expect(fetchGrant).toHaveBeenCalledWith('http://127.0.0.1:9/cindy/model-access', expect.objectContaining({
      body: JSON.stringify({ model: 'old', providerId: 'catalog-provider' }),
    }));
    expect(stream).toHaveBeenCalledTimes(1);
    const snapshot = h.adapter.parseCindyProviderRefreshSnapshot(JSON.stringify({ nonce: 'abcdefghijklmnop', env: {}, aliases }), 'abcdefghijklmnop')!;
    await adapter.refresh(snapshot, h.ctx, new Set());
    allowed = false;
    await expect(request()).rejects.toThrow('not authorized');
    fetchGrant.mockResolvedValueOnce({ ok: true, json: async () => ({ allowed: false, code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED' }) });
    await expect(request()).rejects.toThrow('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]');
    fetchGrant.mockResolvedValueOnce({ ok: true, json: async () => ({ allowed: false, code: 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED' }) });
    await expect(request()).rejects.toThrow('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]');
    fetchGrant.mockRejectedValueOnce(new Error('disconnected'));
    await expect(request()).rejects.toThrow('disconnected');
    expect(stream).toHaveBeenCalledTimes(1);
  });
  const itemLimit = 'Invalid input: Maximum of 1000 items allowed in input.';
  const limitError = (provider: string, status = 400) => provider + ' API error (' + status + '): ' + JSON.stringify({ message: itemLimit });
  it.each([
    { spelling: 'the adapter JSON body', raw: limitError('opencode-go'), saved: limitError('saved-go'), retry: true },
    { spelling: 'the adapter text body', raw: 'opencode-go API error (400): 400 ' + itemLimit, saved: 'saved-go API error (400): 400 ' + itemLimit, retry: true },
    { spelling: 'the fixed OpenAI prefix', raw: limitError('OpenAI'), retry: true },
    { spelling: 'the API Error prefix', raw: 'API Error: 400 Invalid input: Maximum of 256 items allowed in input.', retry: true },
    { spelling: 'another provider', raw: limitError('Other'), retry: false },
    { spelling: 'a longer provider name', raw: limitError('opencode-go-2'), retry: false },
    { spelling: 'a shorter provider name', raw: limitError('opencode'), retry: false },
    { spelling: 'a quoted adapter failure', raw: 'tool failed: ' + limitError('opencode-go'), retry: false },
    { spelling: 'an adapter 429', raw: limitError('opencode-go', 429), retry: false },
    { spelling: 'another adapter 400', raw: 'opencode-go API error (400): {"message":"Invalid input: expected string"}', retry: false },
    { spelling: 'an adapter 413', raw: 'opencode-go API error (413): {"message":"length limit exceeded"}', retry: true },
  ])('keeps the saved connection identity on an input item limit for $spelling', async ({ raw, saved, retry }) => {
    const alias = { id: 'saved-go', name: 'Saved Go', provider: 'opencode-go' };
    const seen: string[] = [];
    const h = loadAdapter([alias], { local: true, fetch: vi.fn(), stream: async function* (model: any) {
      seen.push(model.provider);
      yield { type: 'error', reason: 'error', error: { role: 'assistant', stopReason: 'error', content: [], provider: model.provider, errorMessage: raw } };
    } });
    await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    await h.handlers.get('session_start')!({}, h.ctx);
    const events: any[] = [];
    const stream = await h.providers.get('saved-go')!.streamSimple({ provider: 'saved-go', id: 'old', api: 'openai-responses' }, { messages: [] }, {});
    for await (const event of stream as AsyncIterable<unknown>) events.push(event);
    expect(seen).toEqual(['opencode-go']);
    expect(events).toHaveLength(1);
    expect(events[0].error).toEqual({ role: 'assistant', stopReason: 'error', content: [], provider: 'saved-go', errorMessage: saved ?? raw });
    const history = (provider?: string) => ({ leafId: provider ? 'm' : 'f', tree: [{
      entry: { id: 'u', parentId: null, type: 'message', message: { role: 'user', content: 'draft' } },
      children: [{ entry: { id: 'f', parentId: 'u', type: 'message', message: events[0].error },
        children: provider ? [{ entry: { id: 'm', parentId: 'f', type: 'model_change', provider, modelId: 'm' }, children: [] }] : [] }],
    }] });
    expect(piRetryBranch(history(), 'u')).toEqual({ parentId: null, requestTooLarge: retry });
    if (saved) expect(piRetryBranch(history('opencode-go'), 'u')).toEqual({ parentId: null, requestTooLarge: false });
  });
  it('filters inherited models and authorizes each guest native stream before calling the SDK', async () => {
    let allowed = true;
    const fetchGrant = vi.fn(async () => ({ ok: true, json: async () => ({ allowed }) }));
    const stream = vi.fn(async function* () {});
    const h = loadAdapter([{ id: 'byok', name: 'BYOK', provider: 'native', models: [{ id: 'allowed', grant: 'catalog-a' }] }],
      { fetch: fetchGrant, stream });
    const adapter = await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    h.handlers.get('session_start')!({}, h.ctx);
    const provider = h.providers.get('byok')!;
    expect(provider.getModels()).toEqual([{ provider: 'byok', id: 'allowed' }]);
    const request = (id = 'allowed') => provider.streamSimple({ provider: 'byok', id, api: 'openai-responses' }, { messages: [] }, {});
    await request();
    expect(stream).toHaveBeenCalledTimes(1);
    expect(fetchGrant).toHaveBeenCalledWith('http://127.0.0.1:9/cindy/model-access', expect.objectContaining({
      headers: { Authorization: 'Bearer run-token', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'catalog-a' }),
    }));
    allowed = false;
    await expect(request()).rejects.toThrow('not authorized');
    await expect(request('denied')).rejects.toThrow('not authorized');
    fetchGrant.mockRejectedValueOnce(new Error('disconnected'));
    await expect(request()).rejects.toThrow('disconnected');
    await adapter.refresh({ nonce: 'abcdefghijklmnop', env: {}, aliases: [{ id: 'byok', name: 'BYOK', provider: 'native', models: [] }] }, h.ctx, new Set());
    expect(h.providers.get('byok')!.getModels()).toEqual([]);
    await expect(h.providers.get('byok')!.streamSimple({ id: 'allowed' }, { messages: [] }, {})).rejects.toThrow('not authorized');
    expect(stream).toHaveBeenCalledTimes(1);
  });
  it('validates the entire nonce-bound snapshot before any env or provider mutation', () => {
    const { adapter } = loadAdapter();
    const nonce = 'abcdefghijklmnop';
    const valid = { nonce, env: { CINDY_PI_KEY_NEW: 'secret', CINDY_PI_SESSION_TOKEN: 'token' }, aliases: [
      { id: 'custom:xai', name: 'xAI', provider: 'xai', keyEnv: 'CINDY_PI_KEY_NEW' },
    ] };
    expect(adapter.parseCindyProviderRefreshSnapshot(JSON.stringify(valid), nonce)?.aliases).toEqual(valid.aliases);
    expect(adapter.parseCindyProviderRefreshSnapshot(JSON.stringify({ ...valid, nonce: 'other' }), nonce)).toBeUndefined();
    expect(adapter.parseCindyProviderRefreshSnapshot(JSON.stringify({ ...valid, env: { OPENAI_API_KEY: 'secret' } }), nonce)).toBeUndefined();
    expect(adapter.parseCindyProviderRefreshSnapshot(JSON.stringify({ ...valid, aliases: [
      { ...valid.aliases[0], keyEnv: 'OPENAI_API_KEY' },
    ] }), nonce)).toBeUndefined();
    expect(adapter.parseCindyProviderRefreshSnapshot(JSON.stringify({ ...valid, aliases: [
      { ...valid.aliases[0], keyEnv: 'CINDY_PI_OPENAI_PROXY_KEY' },
    ] }), nonce)).toBeUndefined();
  });

  it('replaces only adapters it registered and refreshes models without clearing extension state', async () => {
    const old = { id: 'old', name: 'Old', provider: 'anthropic', keyEnv: 'CINDY_PI_KEY_OLD' };
    const next = { id: 'next', name: 'Next', provider: 'openai', keyEnv: 'CINDY_PI_KEY_NEXT' };
    const h = loadAdapter([old]);
    const controller = await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    h.handlers.get('session_start')?.({}, h.ctx);
    h.providers.set('package-owned', { id: 'package-owned', auth: {}, getModels: () => [], streamSimple: async () => undefined });
    h.setModels([{ provider: 'next', id: 'new-model' }]);
    const secrets = new Set(['CINDY_PI_KEY_OLD']);
    await controller.refresh({ nonce: 'abcdefghijklmnop', env: { CINDY_PI_KEY_NEXT: 'next-secret' }, aliases: [next] }, h.ctx, secrets);
    expect(h.actions).toEqual(['register:old', 'unregister:old', 'refresh', 'register:next', 'refresh']);
    expect([...h.providers.keys()]).toEqual(['package-owned', 'next']);
    expect(h.env.CINDY_PI_KEY_OLD).toBeUndefined();
    expect(h.env.CINDY_PI_KEY_NEXT).toBe('next-secret');
    expect(JSON.parse(h.env.CINDY_PI_NATIVE_PROVIDER_ADAPTERS!)).toEqual([next]);
    expect(JSON.parse(h.env.CINDY_PI_SECRET_ENV_NAMES!)).toEqual(['CINDY_PI_KEY_NEXT']);
    expect([...secrets]).toEqual(['CINDY_PI_KEY_NEXT']);
    expect([...h.handlers.keys()].sort()).toEqual(['model_select', 'session_shutdown', 'session_start', 'session_switch']);
  });

  it('registers proxy-authenticated providers at startup and after changing auth routes', async () => {
    const proxy = { id: 'minimax-oauth', name: 'MiniMax', provider: 'minimax-cn' };
    const keyed = { id: 'minimax-key', name: 'MiniMax key', provider: 'minimax-cn', keyEnv: 'CINDY_PI_KEY_NEXT' };
    const h = loadAdapter([proxy]);
    const controller = await h.adapter.registerCindyNativeProviderAdapters(h.pi);
    h.handlers.get('session_start')!({}, h.ctx);
    expect(h.providers.get(proxy.id)?.auth).toEqual({});
    expect(h.providers.get(proxy.id)?.getModels()).toEqual([{ provider: proxy.id, id: 'old' }]);

    const secrets = new Set<string>();
    h.setModels([{ provider: keyed.id, id: 'keyed-model' }]);
    await controller.refresh({ nonce: 'abcdefghijklmnop', env: { CINDY_PI_KEY_NEXT: 'fixture-key' }, aliases: [keyed] }, h.ctx, secrets);
    expect(h.providers.has(proxy.id)).toBe(false);
    expect(h.providers.get(keyed.id)?.auth.apiKey).toEqual({ label: 'API key', envVars: ['CINDY_PI_KEY_NEXT'] });

    h.setModels([{ provider: proxy.id, id: 'MiniMax-M3' }]);
    await controller.refresh({ nonce: 'qrstuvwxyzabcdef', env: {}, aliases: [proxy] }, h.ctx, secrets);
    expect([...h.providers.keys()]).toEqual([proxy.id]);
    expect(h.providers.get(proxy.id)?.auth).toEqual({});
    expect(h.providers.get(proxy.id)?.getModels()).toEqual([{ provider: proxy.id, id: 'MiniMax-M3' }]);
    expect(h.env.CINDY_PI_KEY_NEXT).toBeUndefined();
    expect(JSON.parse(h.env.CINDY_PI_NATIVE_PROVIDER_ADAPTERS!)).toEqual([proxy]);
    expect(JSON.parse(h.env.CINDY_PI_SECRET_ENV_NAMES!)).toEqual([]);
    expect(secrets.size).toBe(0);
  });

  it.each([
    ['missing', () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, {}],
    ['configured', () => JSON.stringify({ compaction: { reserveTokens: 1234 } }), { compaction: { reserveTokens: 1234 } }],
  ])('loads legacy runtime settings when the file is %s', (_label, read, expected) => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const initialNativeSettings =');
    const end = source.indexOf("pi.registerCommand('cindy-native-provider-refresh'", start);
    const code = source.slice(start, end) + ';globalThis.settings = initialNativeSettings;';
    const sandbox: Record<string, unknown> = {
      pi: { getSettings: () => { throw new Error('Action methods cannot be called during extension loading'); } },
      process: { env: { PI_CODING_AGENT_DIR: '/fixture' } },
      path: { join: () => '/fixture/settings.json' }, readFileSync: read,
    };
    runInNewContext(code, sandbox);
    expect(sandbox.settings).toEqual(expected);
  });

  it.each(['EACCES', 'invalid-json'])('does not hide %s while loading legacy settings', (kind) => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const initialNativeSettings =');
    const end = source.indexOf("pi.registerCommand('cindy-native-provider-refresh'", start);
    expect(() => runInNewContext(source.slice(start, end), {
      pi: {}, process: { env: { PI_CODING_AGENT_DIR: '/fixture' } },
      path: { join: () => '/fixture/settings.json' },
      readFileSync: () => {
        if (kind === 'EACCES') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return '{';
      },
    })).toThrow();
  });

  it('acknowledges success only after applying a valid staged snapshot', async () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const initialNativeSettings =');
    const end = source.indexOf('if (!currentPermissionState().reviewOnly)', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const code = ts.transpileModule(
      `async function setup(pi: any, nativeProviderAdapters: any, parseCindyProviderRefreshSnapshot: any) {\nconst SECRET_ENV_NAMES = new Set<string>();\n${source.slice(start, end)}\n}\n(globalThis as any).setup = setup;`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const sandbox: Record<string, unknown> = { guestToolGate: null, piCodingAgent: { VERSION: '1.0.0' },
      process: { env: { PI_CODING_AGENT_DIR: '/fixture' } }, path: { join: () => '/fixture/settings.json' },
      readFileSync: () => JSON.stringify({ compaction: { reserveTokens: 1234 } }),
    };
    runInNewContext(code, sandbox);
    const setup = sandbox.setup as (
      pi: unknown, controller: unknown, parse: (raw: unknown, nonce: string) => unknown,
    ) => Promise<void>;
    const handlers = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
    const applied: unknown[] = [];
    let loaded = false;
    await setup({ getSettings: () => {
      if (!loaded) throw new Error('Action methods cannot be called during extension loading');
      return { compaction: { reserveTokens: 1234 } };
    },
      registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        handlers.set(name, command.handler);
      } },
      { refresh: async (snapshot: unknown) => { applied.push(snapshot); } },
      (raw, nonce) => raw === 'valid' ? { nonce, env: {}, aliases: [] } : undefined);
    loaded = true;
    const calls: Array<{ title: string; payload: unknown }> = [];
    const ctx = { ui: { input: async (title: string, raw: string) => {
      const payload = JSON.parse(raw) as unknown;
      calls.push({ title, payload });
      return title === 'cindy:provider-refresh' ? 'valid' : undefined;
    } } };
    await handlers.get('cindy-native-provider-refresh')?.('abcdefghijklmnop', ctx);
    expect(applied).toHaveLength(1);
    expect(calls).toEqual([
      { title: 'cindy:provider-refresh', payload: { nonce: 'abcdefghijklmnop' } },
      { title: 'cindy:provider-refresh-ack', payload: { nonce: 'abcdefghijklmnop', ok: true,
        runtimeSettings: { version: '1.0.0', compaction: { reserveTokens: 1234 } } } },
    ]);
    calls.length = 0;
    await handlers.get('cindy-native-provider-refresh')?.('abcdefghijklmnop', { ui: { input: async (title: string, raw: string) => {
      calls.push({ title, payload: JSON.parse(raw) });
      return title === 'cindy:provider-refresh'
        ? JSON.stringify({ nonce: 'abcdefghijklmnop', operation: 'inspect' }) : undefined;
    } } });
    expect(applied).toHaveLength(1);
    expect(calls.at(-1)?.payload).toMatchObject({ ok: true, runtimeSettings: { version: '1.0.0' } });
  });
});
