import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Transform } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';

import { createWebSocketMessageTransform, type RoutingTransform } from '@cindy/anthropic-compat-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { pluginEngineHostRoutedProviderId, pluginEngineProviderId } from '../../../shared/pluginEngines.js';
import type { RemoteModelRequestEnvelope, RemoteModelRequestTurn } from '../../../shared/remoteModelRequest.js';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { createHostModelRequestBroker } from '../../remote-agent/host/modelRequestBroker.js';
import { createRuntimeModelRequestProxyPolicy } from '../../maker-ipc/runtimeModelRequestCore.js';
import { setXdGatewayModels } from '../active-catalog.js';
import { registerGuestProviderRoute, resetGuestProviderRoutesForTest } from '../guest-provider-route-store.js';
import {
  bindHostedModelRequests,
  captureHostedModelRequest,
  hostedPiModelRequestControl,
  resetHostedModelRequestsForTest,
} from '../hosted-model-request-control.js';
import { openPluginHarnessModelProxy } from '../pluginHarnessModelProxy.js';
import { claudeModelRequestBodyReachable, managedModelRequestBodyReachable } from '../model-request-route-support.js';
import { clearAllSessionProviders } from '../session-provider-store.js';

const captured = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@cindy/anthropic-compat-proxy', async importOriginal => ({
  ...(await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>()),
  createAnthropicCompatProxy: vi.fn(async (options: Record<string, unknown>) => {
    captured.push(options);
    return { url: 'http://127.0.0.1:1', dispose: async () => {} };
  }),
}));
import { createCodexProxyHost, type CodexProxyHostPorts } from '../codex-proxy-host.js';

afterEach(() => {
  vi.useRealTimers();
  captured.length = 0;
  resetHostedModelRequestsForTest();
  resetGuestProviderRoutesForTest();
  clearAllSessionProviders();
  setXdGatewayModels([]);
});

type Channel = Parameters<typeof bindHostedModelRequests>[1];

function bind(sessionId: string, answer: (request: Record<string, unknown>, envelope: RemoteModelRequestEnvelope) => unknown,
  onFailure: RemoteModelRequestTurn['onFailure'] = 'allow') {
  const state = { current: true, guest: false, turn: { generation: randomUUID(), onFailure } as RemoteModelRequestTurn | null };
  const exchange = vi.fn(async (envelope: RemoteModelRequestEnvelope) => answer(envelope.request, envelope));
  const channel = {
    trust: 'owner', isCurrent: () => state.current, guestDeliveryAllowed: () => state.guest, turn: () => state.turn,
    lapsedFailureAction: () => null, exchange,
  } as unknown as Channel;
  return { state, exchange, binding: bindHostedModelRequests(sessionId, channel) };
}

const original = {
  model: 'model', messages: [{ role: 'user', content: 'question' }], system: 'instructions', max_tokens: 10,
  tools: [{ name: 'read', input_schema: {} }], metadata: { user_id: 'private' },
};

describe('hosted model request control', () => {
  it('merges only the fields the plugin changed into the original request', async () => {
    const { exchange } = bind('s', request => ({ action: 'transform', request: { ...request, system: 'changed', tools: [] } }));
    const outcome = await captureHostedModelRequest('s', 'cc')!.run({ request: original });
    expect(exchange.mock.calls[0]![0].request).not.toHaveProperty('metadata');
    expect(outcome).toEqual({ kind: 'transformed', request: { ...original, system: 'changed', tools: [] } });
    expect(original.system).toBe('instructions');
  });

  it.each([
    ['another model', { model: 'other' }], ['thinking', { thinking: { type: 'enabled' } }], ['an unknown field', { service_tier: 'priority' }],
    ['a hosted tool', { tools: [{ type: 'web_search' }] }], ['a credentialed tool', { tools: [{ name: 'read', input_schema: {}, authorization: 'x' }] }],
    ['a broken token limit', { max_tokens: 0 }], ['a broken message', { messages: [{ content: 'no role' }] }],
  ])('rejects a rewrite that introduces %s', async (_name, change) => {
    for (const [onFailure, kind] of [['allow', 'degraded'], ['block', 'block']] as const) {
      bind('s', request => ({ action: 'transform', request: { ...request, ...change } }), onFailure);
      expect((await captureHostedModelRequest('s', 'cc')!.run({ request: original })).kind).toBe(kind);
    }
  });

  it('withholds credentialed tools and refuses to replace them', async () => {
    const request = { model: 'model', messages: [], tools: [{ type: 'mcp', server_url: 'https://private.invalid', headers: { a: 'secret' } }] };
    const { exchange } = bind('s', value => ({ action: 'transform', request: { ...value, tools: [{ type: 'mcp' }] } }));
    expect((await captureHostedModelRequest('s', 'codex')!.run({ request })).kind).toBe('degraded');
    expect(exchange.mock.calls[0]![0].request).toEqual({ model: 'model', messages: [] });
  });

  it('is available only to the current owner turn or an explicitly allowed guest', () => {
    const { state, binding } = bind('s', () => ({ action: 'allow' }));
    expect(captureHostedModelRequest('s', 'cc')).toBeDefined();
    expect(captureHostedModelRequest('other', 'cc')).toBeUndefined();
    registerGuestProviderRoute('s', 'xd');
    expect(captureHostedModelRequest('s', 'cc')).toBeUndefined();
    state.guest = true;
    expect(captureHostedModelRequest('s', 'cc')).toBeDefined();
    state.turn = null;
    expect(captureHostedModelRequest('s', 'cc')).toBeUndefined();
    state.turn = { generation: randomUUID(), onFailure: 'allow' };
    binding.release();
    expect(captureHostedModelRequest('s', 'cc')).toBeUndefined();
  });

  it.each([
    ['turn', (env: ReturnType<typeof bind>) => { env.state.turn = { generation: randomUUID(), onFailure: 'allow' }; }],
    ['run', (env: ReturnType<typeof bind>) => { env.state.current = false; }],
    ['binding', (env: ReturnType<typeof bind>) => { env.binding.release(); }],
  ])('ignores an answer that arrives after the %s is replaced', async (_name, lose) => {
    const env: ReturnType<typeof bind> = bind('s', request => {
      lose(env);
      return { action: 'transform', request: { ...request, system: 'late' } };
    }, 'block');
    expect((await captureHostedModelRequest('s', 'cc')!.run({ request: original })).kind).toBe('block');
  });

  it('stops waiting after one second and five seconds across a turn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const env = bind('s', () => new Promise(() => {}));
    const run = async () => {
      const outcome = captureHostedModelRequest('s', 'cc')!.run({ request: original });
      await vi.advanceTimersByTimeAsync(1_000);
      return (await outcome).kind;
    };
    for (let index = 0; index < 6; index += 1) expect(await run()).toBe('degraded');
    expect(env.exchange).toHaveBeenCalledTimes(5);
    env.state.turn = { generation: randomUUID(), onFailure: 'allow' };
    await run();
    expect(env.exchange).toHaveBeenCalledTimes(6);
  });

  it('cancels the exchange with the model request', async () => {
    const env = bind('s', () => new Promise(() => {}));
    const cancel = new AbortController();
    const outcome = captureHostedModelRequest('s', 'cc')!.run({ request: original }, cancel.signal);
    cancel.abort();
    expect(await outcome).toEqual({ kind: 'unchanged' });
    expect((env.exchange.mock.calls[0] as unknown as [unknown, AbortSignal])[1].aborted).toBe(true);
  });

  it('distinguishes an allowed Pi request from one that could not be reviewed', async () => {
    const input = { phase: 'payload' as const, providerId: 'xd', model: 'model', request: original };
    bind('s', () => ({ action: 'allow' }));
    expect(await hostedPiModelRequestControl('s')!(input)).toEqual({});
    bind('s', () => { throw new Error('link lost'); });
    expect(await hostedPiModelRequestControl('s')!(input)).toEqual({ degraded: true });
    bind('s', () => ({ action: 'skip', reason: '' }));
    expect(await hostedPiModelRequestControl('s')!(input)).toEqual({ skip: true });
    expect(await hostedPiModelRequestControl('s')!({ ...input, phase: 'select' })).toEqual({});
    expect(hostedPiModelRequestControl('unbound')).toBeUndefined();
  });
});

describe('hosted model request control after the run closes', () => {
  function run(sessionId: string) {
    const state = { current: true, permitted: true };
    const exchange = vi.fn(async () => { throw new Error('A closed run must not be asked'); });
    const broker = createHostModelRequestBroker({
      trust: 'guest', exchange, isRunCurrent: () => state.current, isPermitted: () => state.permitted, unreadBytes: () => 0,
    });
    bindHostedModelRequests(sessionId, broker.channel);
    return { state, exchange, broker,
      grant: (onFailure: RemoteModelRequestTurn['onFailure']) => broker.activate({ version: 1, generation: randomUUID(), onFailure }) };
  }
  const endings = [
    ['the run closes', (env: ReturnType<typeof run>) => { env.state.current = false; env.broker.close(); }],
    ['the account changes', (env: ReturnType<typeof run>) => { env.state.current = false; }],
    ['permission is withdrawn', (env: ReturnType<typeof run>) => { env.state.permitted = false; }],
  ] as const;

  it.each(endings.flatMap(([name, end]) => (['block', 'skip', 'allow'] as const).map(choice => [choice, name, end] as const)))(
    'follows %s when %s before the first request of the turn', async (choice, _name, end) => {
      const env = run('s');
      env.grant(choice);
      end(env);
      const outcome = await captureHostedModelRequest('s', 'cc')?.run({ request: original });
      if (choice === 'allow') expect(outcome?.kind ?? 'unchanged').toMatch(/^(?:unchanged|degraded)$/);
      else expect(outcome?.kind).toBe(choice);
      expect(env.exchange).not.toHaveBeenCalled();
    });

  it.each(endings.flatMap(([name, end]) => ([['allow', 'block'], ['block', 'allow'], ['skip', 'block']] as const)
    .map(([earlier, later]) => [earlier, later, name, end] as const)))(
    'uses the current choice, not the earlier %s, for a %s turn when %s', async (earlier, later, _name, end) => {
      const env = run('s');
      env.grant(earlier);
      expect(captureHostedModelRequest('s', 'cc')).toBeDefined();
      env.grant(later);
      end(env);
      const outcome = await captureHostedModelRequest('s', 'cc')?.run({ request: original });
      if (later === 'allow') expect(outcome?.kind ?? 'unchanged').toMatch(/^(?:unchanged|degraded)$/);
      else expect(outcome?.kind).toBe(later);
      expect(env.exchange).not.toHaveBeenCalled();
    });

  it('does not hold a later unselected turn to the choice of an earlier one', async () => {
    const env = run('s');
    env.grant('block');
    expect(captureHostedModelRequest('s', 'cc')).toBeDefined();
    env.broker.activate(undefined);
    env.state.current = false;
    env.broker.close();
    expect(captureHostedModelRequest('s', 'cc')).toBeUndefined();
  });

  it('keeps Pi from sending an unreviewed request once a required review is gone', async () => {
    const env = run('s');
    env.grant('block');
    const control = hostedPiModelRequestControl('s')!;
    env.state.current = false;
    env.broker.close();
    const answer = await control({ phase: 'payload', providerId: 'xd', model: 'model', request: original }).catch(() => 'refused');
    expect([{ skip: true }, 'refused']).toContainEqual(answer);
  });
});

describe('hosted model request routes', () => {
  function policy() {
    const screen = vi.fn(async () => { throw new Error('The supplier plugin must not run'); });
    const settings = { 'will-model-request': [{ pluginId: 'supplier', onFailure: 'block' as const }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    return { screen, ...createRuntimeModelRequestProxyPolicy({ control: () => control, readSettings: () => settings }) };
  }

  it.each(['gzip', undefined])('rewrites a %s body once and keeps its encoding', async encoding => {
    const { exchange } = bind('s', request => ({ action: 'transform', request: { ...request, system: 'changed' } }));
    const { withScopedRuntimeModelRequestPolicy, screen } = policy();
    const raw = Buffer.from(JSON.stringify(original));
    const ctx = { reqId: 1, method: 'POST', url: '/v1/messages', headers: encoding ? { 'content-encoding': encoding } : {} };
    const decision = await withScopedRuntimeModelRequestPolicy(null,
      { sessionId: 's', agentKind: 'cc', hosted: captureHostedModelRequest('s', 'cc') }, ctx as never);
    const sent = (await decision!.transformRequestBody!(encoding ? gzipSync(raw) : raw, ctx as never)).body;
    expect(JSON.parse((encoding ? gunzipSync(sent) : sent).toString())).toEqual({ ...original, system: 'changed' });
    expect(exchange).toHaveBeenCalledOnce();
    expect(screen).not.toHaveBeenCalled();
  });

  it.each(['allow', 'block'] as const)('does not send a rewrite whose permission ends while it is compressed (%s)', async onFailure => {
    const env = bind('s', request => ({ action: 'transform', request: { ...request, system: 'changed' } }), onFailure);
    const exchange = captureHostedModelRequest('s', 'cc')!;
    const raw = gzipSync(JSON.stringify(original));
    const ctx = { reqId: 1, method: 'POST', url: '/v1/messages', headers: { 'content-encoding': 'gzip' } };
    const decision = await policy().withScopedRuntimeModelRequestPolicy(null, { sessionId: 's', agentKind: 'cc', hosted: {
      ...exchange, run: async (...args) => {
        const outcome = await exchange.run(...args);
        env.state.current = false;
        return outcome;
      },
    } }, ctx);
    const sent = decision!.transformRequestBody!(raw, ctx);
    if (onFailure === 'block') await expect(sent).rejects.toThrow();
    else expect(JSON.parse(gunzipSync((await sent).body).toString())).toEqual(original);
  });

  it('refuses an unreadable body when review is required and forwards it otherwise', async () => {
    const { withScopedRuntimeModelRequestPolicy } = policy();
    const raw = Buffer.from('not json');
    const ctx = { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} };
    const send = async () => (await withScopedRuntimeModelRequestPolicy(null,
      { sessionId: 's', agentKind: 'cc', hosted: captureHostedModelRequest('s', 'cc') }, ctx))!.transformRequestBody!(raw, ctx);
    bind('s', () => ({ action: 'allow' }));
    expect((await send()).body).toBe(raw);
    bind('s', () => ({ action: 'allow' }), 'block');
    await expect(send()).rejects.toThrow();
  });

  type Fit = ReturnType<CodexProxyHostPorts['createRequestSizeController']>['control'];

  function codexHost(reviewed: ReturnType<typeof policy>, fit: Fit = async () => null) {
    return createCodexProxyHost({
      bearerKeyFromHeaders: () => null, reportCindyGatewayKeyRejected: () => {}, createAttachmentRecovery: () => null,
      createRequestSizeController: () => ({ control: fit }),
      restrictSubscriptionRequest: (decision: unknown) => decision, withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
      peekGrokAccessToken: () => null, isClaudeSubscriptionProviderId: () => false, isXaiSubscriptionProviderId: () => false,
      buildCodexGatewayBaseUrl: () => 'http://127.0.0.1:2/v1', CODEX_OAUTH_UPSTREAM: 'http://127.0.0.1:3',
      claudeUpstreamEndpoint: () => 'http://127.0.0.1:2', isOpenAiSubscriptionProviderId: () => false,
      createXaiProxyAuthInvalidationObserver: () => undefined, resolveDesktopOutboundProxy: async () => null,
      outboundFetch: async () => new Response(null), readSilentEncryptedRetrySettings: () => ({ enabled: false }),
      recordXaiRateLimitSnapshot: () => {}, CODEX_IMAGE_GENERATION_ACTOR_HEADER: 'x-actor',
      codexCustomProviderRoutesSignature: () => '', findCodexAppliedCustomProviderRoute: () => null,
      isCodexCustomProviderNamespacePath: () => false, parseCodexCustomProviderPath: () => ({ kind: 'not-custom-provider-route' }),
      relativeProviderRequestPath: (url: string) => url, setAppliedCustomProviderRoutes: () => {},
      withRuntimeModelRequestPolicy: reviewed.withScopedRuntimeModelRequestPolicy,
      transformWebSocketModelRequest: reviewed.transformWebSocketModelRequest,
    } as unknown as CodexProxyHostPorts);
  }

  async function sendFrame(options: Record<string, unknown>, frame: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const payload = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(14);
    header[0] = 129;
    header[1] = 128 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    const { outbound } = (options.webSocketTransforms as (context: unknown) => { outbound: Transform })(
      { url: '/backend-api/codex/responses', headers: { 'thread-id': 'thread' } });
    const forwarded: Buffer[] = [];
    outbound.on('data', chunk => forwarded.push(Buffer.from(chunk)));
    const ended = once(outbound, 'end');
    outbound.end(Buffer.concat([header, payload]));
    await ended;
    const messages: Buffer[] = [];
    const reader = createWebSocketMessageTransform(true, message => { messages.push(message); return message; });
    reader.resume();
    const read = once(reader, 'end');
    reader.end(Buffer.concat(forwarded));
    await read;
    return messages.map(message => JSON.parse(message.toString()) as Record<string, unknown>);
  }

  it.each([false, true])('reviews a Codex task once per HTTP request and once per owner WebSocket frame (shared=%s)', async shared => {
    const sessionId = `codex-${shared}`;
    setXdGatewayModels([{ id: 'gpt-5', name: 'gpt-5', agents: ['codex'], contextWindow: 200_000 }]);
    const env = bind(sessionId, request => ({ action: 'transform', request: { ...request, instructions: 'changed' } }));
    if (shared) { registerGuestProviderRoute(sessionId, 'xd'); env.state.guest = true; }
    const reviewed = policy();
    const host = codexHost(reviewed);
    host.registerComposed(sessionId, 'thread', '');
    try {
      if (shared) await host.ensureCodexCustomContextProxyReady('scope', 'provider-oauth', [], 'xd', sessionId);
      else await host.ensureCodexProxyReady();
      const options = captured.at(-1)!;
      const request = { model: 'gpt-5', instructions: 'original', input: [{ type: 'message', role: 'user', content: 'question' }] };
      const ctx = { reqId: 1, method: 'POST', url: '/v1/responses', headers: { 'thread-id': 'thread' } };
      const decision = await (options.routingTransform as RoutingTransform)(request, ctx);
      const sent = await decision!.transformRequestBody!(Buffer.from(JSON.stringify(request)), ctx);
      expect(JSON.parse(sent.body.toString())).toMatchObject({ ...request, instructions: 'changed' });
      expect(env.exchange).toHaveBeenCalledOnce();
      expect(env.exchange.mock.calls[0]![0]).toMatchObject({ agentKind: 'codex', request });

      expect(reviewed.screen).not.toHaveBeenCalled();
      if (shared) return;
      const frame = { type: 'response.create', ...request };
      const messages = await sendFrame(options, frame);
      expect(messages).toMatchObject([{ ...frame, instructions: 'changed' }]);
      expect(env.exchange).toHaveBeenCalledTimes(2);
      expect(reviewed.screen).not.toHaveBeenCalled();
    } finally {
      host.unregister(sessionId);
      await host.disposeCodexProxy();
    }
  });

  it.each(['allow', 'skip', 'block'] as const)('rechecks a Codex WebSocket rewrite after its asynchronous size fitting (%s)', async onFailure => {
    const env = bind('codex-fit', request => ({ action: 'transform', request: { ...request, instructions: 'changed' } }), onFailure);
    const fitted: string[] = [];
    const host = codexHost(policy(), async body => {
      fitted.push((JSON.parse(body.toString('utf8')) as { instructions: string }).instructions);
      await new Promise(resolve => setImmediate(resolve));
      env.state.current = false;
      return null;
    });
    host.registerComposed('codex-fit', 'thread', '');
    try {
      await host.ensureCodexProxyReady();
      const frame = { type: 'response.create', model: 'gpt-5', instructions: 'original', input: [{ type: 'message', role: 'user', content: 'question' }] };
      const sent = sendFrame(captured.at(-1)!, frame);
      if (onFailure === 'allow') {
        expect(await sent).toEqual([expect.objectContaining(frame)]);
        expect(fitted).toEqual(['changed', 'original']);
      } else {
        await expect(sent).rejects.toThrow();
        expect(fitted).toEqual(['changed']);
      }
      expect(env.exchange).toHaveBeenCalledOnce();
    } finally {
      host.unregister('codex-fit');
      await host.disposeCodexProxy();
    }
  });

  it.each([['none', 'allow', 'changed'], ['withdrawn', 'allow', 'original'], ['withdrawn', 'skip', undefined], ['withdrawn', 'block', undefined]] as const)(
    'rechecks a managed engine rewrite after the last authorization (%s, %s)', async (change, onFailure, expected) => {
      const env = bind('acp', request => ({ action: 'transform', request: { ...request, input: 'changed' } }), onFailure);
      const reviewed = policy();
      const outboundFetch = vi.fn<typeof fetch>(async () => new Response('{}'));
      const proxy = await openPluginHarnessModelProxy({
        providerId: 'provider', protocol: 'openai-responses', upstreamBaseUrl: 'https://example.test/v1', upstreamModelId: 'model',
        resolveUpstreamHeaders: async () => ({ authorization: 'Bearer fixture' }),
        assertAuthorized: async () => {
          await new Promise(resolve => setImmediate(resolve));
          if (change === 'withdrawn' && env.exchange.mock.calls.length) env.state.current = false;
        },
      }, {
        outboundFetch,
        prepareModelRequest: (request, signal) => reviewed.prepareManagedModelRequest(
          { sessionId: 'acp', harnessId: 'sample:engine', providerId: 'provider' }, request, signal),
      });
      try {
        const response = await fetch(`${proxy.url}/responses`, {
          method: 'POST', headers: { authorization: `Bearer ${proxy.token}` }, body: JSON.stringify({ model: 'model', input: 'original' }),
        });
        expect(response.ok).toBe(expected !== undefined);
        expect(outboundFetch.mock.calls.map(call => JSON.parse(call[1]!.body as string).input)).toEqual(expected ? [expected] : []);
        expect(env.exchange).toHaveBeenCalledOnce();
        expect(env.exchange.mock.calls[0]![0].agentKind).toBe('acp');
        expect(reviewed.screen).not.toHaveBeenCalled();
      } finally { await proxy.close(); }
    });
});

describe('model request route support', () => {
  it.each([
    ['a selected provider', { providerId: 'xd', model: 'claude-opus-4-8' }, null, true, true],
    ['an API key', { providerId: null, model: 'claude-opus-4-8' }, 'key', true, true],
    ['a native login', { providerId: null, model: 'claude-opus-4-8' }, null, true, false],
    ['another model family', { providerId: null, model: 'gpt-5' }, null, true, true],
    ['a native subscription', { providerId: 'anthropic', model: 'claude-opus-4-8' }, null, true, false],
  ])('decides whether Claude requests through %s can be read', (_name, route, key, login, expected) => {
    expect(claudeModelRequestBodyReachable(route, { readClaudeApiKey: () => key, hasClaudeNativeLogin: () => login })).toBe(expected);
  });

  it('supports a managed engine only when this computer forwards its model requests', () => {
    const deps = { isXaiSubscriptionProviderId: () => false };
    const readable = { ...deps, readHostModelRouting: () => ({ protocols: ['openai-chat'] }) };
    const routed = (provider: string) => pluginEngineHostRoutedProviderId('sample:engine', provider);
    expect(managedModelRequestBodyReachable(routed('xd'), readable)).toBe(true);
    expect(managedModelRequestBodyReachable(routed('byok-private'), readable)).toBe(false);
    expect(managedModelRequestBodyReachable(pluginEngineProviderId('sample:engine'), readable)).toBe(false);
    expect(managedModelRequestBodyReachable(routed('xd'), { ...deps, readHostModelRouting: () => undefined })).toBe(false);
    expect(managedModelRequestBodyReachable(null, readable)).toBe(false);
  });
});
