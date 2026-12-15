import { describe, expect, it, vi } from 'vitest';
import { createAnthropicCompatProxy } from '@cindy/anthropic-compat-proxy';

const captured = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>()),
  createAnthropicCompatProxy: vi.fn(async (options: Record<string, unknown>) => {
    captured.push(options);
    return { url: 'http://127.0.0.1:1', dispose: async () => {} };
  }),
}));

import { createAnthropicCompatProxyHost, type AnthropicCompatProxyHostPorts } from '../anthropicCompatProxyHostCore.js';

const requestSizeController: ReturnType<AnthropicCompatProxyHostPorts['createRequestSizeController']> = { control: async () => null };

const ports = (): AnthropicCompatProxyHostPorts => ({
  createRequestSizeController: () => requestSizeController,
  createAttachmentRecovery: () => null,
  outboundFetch: async () => new Response(null),
  isOpenAiSubscriptionProviderId: () => false,
  createPiWebSocketRequestPreparer: () => async () => null,
  resolvePiWebSocketUpstream: () => null,
  piWebSocketTransforms: () => [],
  isClaudeSubscriptionProviderId: () => false,
  isXaiSubscriptionProviderId: () => false,
  getPiNativeSubscriptionHandler: () => async () => {},
  getResponsesBridgeHandler: () => null,
  subscriptionRequestAllowsFast: () => false,
  withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
  resolveDesktopOutboundProxy: async () => null,
  claudeUpstreamEndpoint: () => 'http://127.0.0.1:2',
  readSilentEncryptedRetrySettings: () => ({ enabled: false }),
} as unknown as AnthropicCompatProxyHostPorts);

describe('the optional inbound check port', () => {
  it('is absent from the proxy options unless given, and changes nothing else', async () => {
    await createAnthropicCompatProxyHost(ports()).ensureAnthropicCompatProxyReady();
    const gate = () => null;
    await createAnthropicCompatProxyHost({ ...ports(), authorizeInbound: gate }).ensureAnthropicCompatProxyReady();
    const [without, withGate] = captured;
    expect(without).toBeDefined();
    expect(without!.requestSizeController).toBe(requestSizeController);
    expect('authorizeInbound' in without!).toBe(false);
    expect(withGate!.authorizeInbound).toBe(gate);
    expect(Object.keys(withGate!).filter(key => key !== 'authorizeInbound')).toEqual(Object.keys(without!));
  });
});

it('binds Claude payload scope to the current host session mapping', async () => {
  const eligible: Array<() => boolean> = [];
  const policy: NonNullable<AnthropicCompatProxyHostPorts['withRuntimeModelRequestPolicy']> = (decision, identity) => {
    expect(identity).toMatchObject({ agentKind: 'cc', sessionId: 'main' });
    eligible.push(identity.companionEligible!);
    return Promise.resolve(decision);
  };
  const proxy = createAnthropicCompatProxyHost({ ...ports(), withRuntimeModelRequestPolicy: policy });
  let sessionId: string | null = 'main';
  proxy.setClaudeProxySessionIdResolver(sdkId => sdkId === 'registered-sdk' ? sessionId : null);
  const route = proxy.createModelRoutingTransform();
  const request = { model: 'claude-sonnet', messages: [{ role: 'user', content: 'body' }] };
  const send = (sdkId: string) => route(request, {
    reqId: 1, method: 'POST', url: '/v1/messages', headers: { 'x-claude-code-session-id': sdkId },
  });
  await send('unregistered-sdk');
  expect(eligible).toHaveLength(0);
  await send('registered-sdk');
  expect(eligible).toHaveLength(1);
  expect(eligible[0]!()).toBe(true);
  sessionId = null;
  expect(eligible[0]!()).toBe(false);
});

it('keeps local Claude subagent requests under the local runtime policy', async () => {
  const policy = vi.fn<NonNullable<AnthropicCompatProxyHostPorts['withRuntimeModelRequestPolicy']>>(decision => decision);
  const proxy = createAnthropicCompatProxyHost({ ...ports(), withRuntimeModelRequestPolicy: policy });
  proxy.setClaudeProxySessionIdResolver(() => 'main');
  await proxy.createModelRoutingTransform()({ model: 'claude-sonnet', messages: [{ role: 'user', content: 'body' }] }, {
    reqId: 1, method: 'POST', url: '/v1/messages',
    headers: { 'x-claude-code-session-id': 'sdk', 'x-claude-code-agent-id': 'subagent' },
  });
  expect(policy).toHaveBeenCalledOnce();
  expect(policy.mock.calls[0]![1]).toMatchObject({ agentKind: 'cc', sessionId: 'main' });
  expect(policy.mock.calls[0]![1].hosted).toBeUndefined();
});

describe('proxy startup and launch endpoint', () => {
  const handle = () => ({ url: 'http://127.0.0.1:12345', dispose: vi.fn(async () => {}) });
  type Handle = Awaited<ReturnType<typeof createAnthropicCompatProxy>>;

  it('waits for one in-flight creation before materializing either launch endpoint', async () => {
    let complete!: (value: Handle) => void;
    const create = vi.mocked(createAnthropicCompatProxy);
    create.mockClear();
    create.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const proxy = createAnthropicCompatProxyHost(ports());
    let settled = false;
    const first = proxy.ensureAnthropicCompatProxyReady();
    const second = proxy.resolveClaudeAgentEndpoint().then(url => { settled = true; return url; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(false);
    const listener = handle();
    complete(listener as Handle);
    await first;
    expect(await second).toBe(listener.url);
    expect(create).toHaveBeenCalledOnce();
    await proxy.disposeAnthropicCompatProxy();
    expect(listener.dispose).toHaveBeenCalledOnce();
  });

  it('rejects the launch after failure and recovers on the next explicit attempt', async () => {
    const create = vi.mocked(createAnthropicCompatProxy);
    create.mockRejectedValueOnce(new Error('EADDRINUSE fixture'));
    const proxy = createAnthropicCompatProxyHost(ports());
    await expect(proxy.resolveClaudeAgentEndpoint()).rejects.toThrow('Local model proxy is not ready');
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(false);
    const listener = handle();
    create.mockResolvedValueOnce(listener as Handle);
    expect(await proxy.resolveClaudeAgentEndpoint()).toBe(listener.url);
    await proxy.disposeAnthropicCompatProxy();
  });

  it('disposes a late listener and lets a new ensure wait for shutdown before recovering', async () => {
    let complete!: (value: Handle) => void;
    const create = vi.mocked(createAnthropicCompatProxy);
    create.mockClear();
    create.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const proxy = createAnthropicCompatProxyHost(ports());
    const start = proxy.ensureAnthropicCompatProxyReady();
    await Promise.resolve();
    const stop = proxy.disposeAnthropicCompatProxy();
    const next = handle();
    create.mockResolvedValueOnce(next as Handle);
    const recovered = proxy.resolveClaudeAgentEndpoint();
    const late = handle();
    complete(late as Handle);
    await Promise.all([start, stop]);
    expect(await recovered).toBe(next.url);
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(next.dispose).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(2);
    await proxy.disposeAnthropicCompatProxy();
  });
});
