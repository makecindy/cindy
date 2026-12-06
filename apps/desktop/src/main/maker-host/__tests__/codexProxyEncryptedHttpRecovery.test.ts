/**
 * WS 命中 invalid_encrypted_content 后经 426 落回 HTTP 的端到端恢复。
 *
 * 实测（2026-10-18）：任务从网关模型切到 ChatGPT 订阅后，订阅后端在 WS 上回 400
 * invalid_encrypted_content，但同一历史走 HTTP 时回 200 + 一条 SSE error 事件，从不回 400。
 * 只认 400/422 的 recoveryRules 因此永远不触发，每轮都以
 * "stream closed before response.completed" 失败。
 *
 * codexProxyHost.test.ts 把剥离链路整体 mock 成 no-op，看不到请求体是否真被清洗；本文件
 * 保留真实的 strip controller / active strip transform / recovery rule，只把上游换成本地
 * 模拟订阅后端的 server。
 */
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

const proxyUpstream = vi.hoisted(() => ({ url: '' }));
const agnesBase = 'https://apihub.agnes-ai.com/v1';
// Keep the real selected URL through routing and normalization. Substitute only
// the last HTTPS socket so the fixture cannot contact the external provider.
vi.mock('node:https', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:https')>(),
  request(options: import('node:http').RequestOptions, callback: (res: IncomingMessage) => void) {
    if (options.hostname !== 'apihub.agnes-ai.com') throw new Error('Unexpected HTTPS destination in loopback test');
    return httpRequest({ ...options, protocol: 'http:', hostname: '127.0.0.1',
      port: new URL(proxyUpstream.url).port, agent: false }, callback);
  },
}));
const silentEncryptedRetry = vi.hoisted(() => ({ enabled: true }));

vi.mock('../silent-encrypted-retry-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../silent-encrypted-retry-store.js')>(),
  readSilentEncryptedRetrySettings: () => ({ enabled: silentEncryptedRetry.enabled }),
}));

// Proxy routing does not perform standby-share cloud mutations. Keep this
// external writer outside the test process rather than booting the whole app.
vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({
  disableShareAvailability: () => { throw new Error('Unexpected standby-share mutation in proxy test'); },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: vi.fn(() => '/tmp/cindy-codex-encrypted-recovery-test'), getAppPath: vi.fn(() => process.cwd()) },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../logger.js', () => {
  const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { createLogger: () => logger, getLogLevel: () => 'info', getLogDir: () => '/tmp/cindy-codex-encrypted-recovery-test/logs' };
});
vi.mock('../../clientEndpointsService.js', async () => {
  const { TEST_CLIENT_ENDPOINTS } = await import('../../../test/vitest/clientEndpointsFixture');
  return {
    getClientEndpoint: (key: keyof typeof TEST_CLIENT_ENDPOINTS) => TEST_CLIENT_ENDPOINTS[key],
  };
});
vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => TEST_XD_GATEWAY_BASE_URL };
});
// 只把上游指向本地模拟 server；剥离相关的 transform / rule / controller 全部保持真实。
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>();
  return {
    ...actual,
    createAnthropicCompatProxy: (opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts,
        upstream: proxyUpstream.url,
        resolveOutboundProxy: () => null,
        resolveWebSocketUpstream: (ctx) => (opts.resolveWebSocketUpstream?.(ctx) ? proxyUpstream.url : null),
        routingTransform: async (body, ctx) => {
          const decision = await opts.routingTransform?.(body, ctx);
          return decision?.upstreamOverride === agnesBase ? decision : { ...decision, upstreamOverride: proxyUpstream.url };
        },
      }),
  };
});

import {
  armCodexHttpRecovery,
  disposeCodexProxy,
  ensureCodexProxyReady,
  getCodexProxyEndpoint,
  registerComposed,
  setCodexProxyAuthInjection,
  unregister,
} from '../codex-proxy-host.desktop';

const ENCRYPTED_ERROR = {
  type: 'error',
  status: 400,
  error: {
    type: 'invalid_request_error',
    code: 'invalid_encrypted_content',
    param: 'input',
    message: 'The encrypted content for item rs_gateway could not be verified. Reason: Encrypted content could not be decrypted or parsed.',
  },
};

// 历史来自另一个供应商：reasoning 的密文当前账号解不开。
const HISTORY = {
  model: 'gpt-6.1-sol',
  stream: true,
  input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '上一轮的问题' }] },
    { type: 'reasoning', id: 'rs_gateway', summary: [], encrypted_content: 'gAAAA-issued-by-gateway' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '上一轮的回答' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
  ],
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

// Test value (#11278): exercise the production host/proxy/retry chain, which the
// mocked codexProxyHost tests cannot cover. Minimal failure: a historic tool MP3
// followed by attachment-free text receives this exact 400. Unit tier, ephemeral
// loopback upstream only; no native transcript, account or provider is accessed.
const AUDIO_ERROR = { error: { type: 'invalid_request_error', param: 'input', message: 'Audio input is not available.' } };
const AUDIO_PART = { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,SUQz' };
const AUDIO_HISTORY = {
  model: 'gpt-6.2-sol',
  input: [
    { type: 'custom_tool_call', id: 'ctc_audio', call_id: 'call_audio', name: 'play', input: 'music' },
    { type: 'custom_tool_call_output', id: 'ctco_audio', call_id: 'call_audio', output: [
      { type: 'input_text', text: 'Here is the recording.' }, AUDIO_PART,
      { type: 'input_image', image_url: 'https://example.invalid/cover.png' },
    ] },
    { type: 'reasoning', id: 'rs_audio', summary: [], encrypted_content: 'valid-opaque-reasoning' },
    { role: 'user', content: 'Continue with text only.' },
  ],
};

async function postReplay(body: unknown, threadId = 'thread-audio') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(`${getCodexProxyEndpoint()}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': threadId },
    }, (res) => { void readBody(res).then(body => resolve({ status: res.statusCode!, body }), reject); });
    req.once('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('Codex historic tool audio recovery (#11278)', () => {
  afterEach(async () => {
    unregister('session-audio');
    unregister('session-other');
    await disposeCodexProxy();
  });

  it('recovers text-only replay and scopes later stripping to the recovered thread, model and upstream', async () => {
    const sent: typeof AUDIO_HISTORY[] = [];
    let acceptsAudio = false;
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req));
      sent.push(body);
      const hasAudio = JSON.stringify(body.input).includes('input_audio');
      res.writeHead(hasAudio && !acceptsAudio ? 400 : 200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(hasAudio && !acceptsAudio ? AUDIO_ERROR : { id: 'resp_ok', output: [] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const original = JSON.stringify(AUDIO_HISTORY);
    try {
      setCodexProxyAuthInjection('oauth-bearer');
      await ensureCodexProxyReady();
      registerComposed('session-audio', 'thread-audio', 'PRODUCT_PROMPT');
      registerComposed('session-other', 'thread-other', 'PRODUCT_PROMPT');
      expect((await postReplay(AUDIO_HISTORY)).status).toBe(200);
      expect(sent).toHaveLength(2);
      expect(sent[0]!.input).toEqual(AUDIO_HISTORY.input);
      const expected = structuredClone(AUDIO_HISTORY.input);
      expected[1]!.output![1] = { type: 'input_text', text: '[Audio omitted: this model does not accept audio input.]' };
      expect(sent[1]!.input).toEqual(expected);
      expect(JSON.stringify(AUDIO_HISTORY)).toBe(original);

      expect((await postReplay(AUDIO_HISTORY)).status).toBe(200);
      expect(sent).toHaveLength(3);
      expect(sent[2]!.input).toEqual(expected);
      acceptsAudio = true;
      await postReplay(AUDIO_HISTORY, 'thread-other');
      expect(sent.at(-1)!.input).toEqual(AUDIO_HISTORY.input);
      await postReplay({ ...AUDIO_HISTORY, model: 'gpt-audio' });
      expect(sent.at(-1)!.input).toEqual(AUDIO_HISTORY.input);
      // Switching back cannot resurrect the old marker.
      await postReplay(AUDIO_HISTORY);
      expect(sent.at(-1)!.input).toEqual(AUDIO_HISTORY.input);

      acceptsAudio = false;
      await postReplay(AUDIO_HISTORY);
      await disposeCodexProxy();
      await ensureCodexProxyReady();
      registerComposed('session-audio', 'thread-audio', 'PRODUCT_PROMPT');
      acceptsAudio = true;
      await postReplay(AUDIO_HISTORY);
      expect(sent.at(-1)!.input).toEqual(AUDIO_HISTORY.input);

      acceptsAudio = false;
      await postReplay(AUDIO_HISTORY);
      acceptsAudio = true;
      // Same wire model on a different upstream must be tried with intact audio.
      proxyUpstream.url += '/alternate';
      await postReplay(AUDIO_HISTORY);
      expect(sent.at(-1)!.input).toEqual(AUDIO_HISTORY.input);

      acceptsAudio = false;
      await postReplay(AUDIO_HISTORY);
      unregister('session-audio');
      registerComposed('session-audio', 'thread-audio', 'PRODUCT_PROMPT');
      acceptsAudio = true;
      await postReplay(AUDIO_HISTORY);
      expect(sent.at(-1)!.input).toEqual(AUDIO_HISTORY.input);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('does not retry unrelated failures or user audio, and retries a matching rejection at most once', async () => {
    const sent: unknown[] = [];
    let error = AUDIO_ERROR;
    let status = 400;
    const upstream = createServer(async (req, res) => {
      sent.push(JSON.parse(await readBody(req)));
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(error));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    try {
      setCodexProxyAuthInjection('oauth-bearer');
      await ensureCodexProxyReady();
      registerComposed('session-audio', 'thread-audio', 'PRODUCT_PROMPT');
      error = { error: { ...AUDIO_ERROR.error, message: 'Invalid audio format.' } };
      expect((await postReplay(AUDIO_HISTORY)).status).toBe(400);
      expect(sent).toHaveLength(1);
      error = AUDIO_ERROR;
      status = 500;
      expect((await postReplay(AUDIO_HISTORY)).status).toBe(500);
      expect(sent).toHaveLength(2);
      status = 400;
      expect((await postReplay({ model: AUDIO_HISTORY.model, input: [{ role: 'user', content: [AUDIO_PART] }] })).status).toBe(400);
      expect(sent).toHaveLength(3);
      const rejected = await postReplay(AUDIO_HISTORY);
      expect(rejected.status).toBe(400);
      expect(JSON.parse(rejected.body)).toEqual(AUDIO_ERROR);
      expect(sent).toHaveLength(5);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });
});

describe('codex body recovery after WebSocket → HTTP fallback', () => {
  afterEach(async () => {
    unregister('session-switched');
    await disposeCodexProxy();
  });

  it.each([
    { reason: 'encrypted_content', history: HISTORY, error: ENCRYPTED_ERROR, rejectedField: 'encrypted_content' },
    { reason: 'responses_tool_audio', history: { ...AUDIO_HISTORY, stream: true }, error: { type: 'error', status: 400, ...AUDIO_ERROR }, rejectedField: 'input_audio' },
  ])('repairs $reason on the first HTTP replay instead of waiting for an upstream 400', async ({ reason, history, error, rejectedField }) => {
    const httpBodies: string[] = [];
    // 模拟 ChatGPT 订阅后端：WS 回 400 错误帧；HTTP 对同样的历史回 200 + SSE error，不给 400。
    const upstream = createServer(async (req, res) => {
      const body = await readBody(req);
      httpBodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      if (body.includes(rejectedField)) {
        res.end(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
        return;
      }
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ok', output: [] } })}\n\n`);
    });
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', () => ws.send(JSON.stringify(error)));
    }));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    let client: WebSocket | null = null;
    try {
      setCodexProxyAuthInjection('oauth-bearer');
      await ensureCodexProxyReady();
      const proxyUrl = getCodexProxyEndpoint();
      registerComposed('session-switched', 'thread-switched', 'PRODUCT_PROMPT');

      client = new WebSocket(`${proxyUrl.replace(/^http/, 'ws')}/v1/responses`, { headers: { 'thread-id': 'thread-switched' } });
      await once(client, 'open');
      const rejection = once(client, 'message');
      client.send(JSON.stringify({ type: 'response.create', ...history }));
      const [frame] = await rejection;
      expect(armCodexHttpRecovery({
        sessionId: 'session-switched',
        threadId: 'thread-switched',
        message: JSON.stringify(JSON.parse(frame.toString())),
      })).toBe(reason);

      // Codex 收到 426 后改发 HTTP，带着同一份历史。
      const replay = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(`${proxyUrl}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': 'thread-switched' },
        }, (res) => { void readBody(res).then(resolve, reject); });
        req.once('error', reject);
        req.end(JSON.stringify(history));
      });

      expect(replay).toContain('response.completed');
      expect(httpBodies).toHaveLength(1);
      const sent = JSON.parse(httpBodies[0]!) as { input: Array<Record<string, unknown>> };
      expect(JSON.stringify(sent.input)).not.toContain(rejectedField);
      if (reason === 'responses_tool_audio') {
        expect(sent.input[1]).toMatchObject({ id: 'ctco_audio', call_id: 'call_audio' });
        expect(sent.input[2]).toEqual(AUDIO_HISTORY.input[2]);
        expect(sent.input[3]).toEqual(AUDIO_HISTORY.input[3]);
      }
      // 可读的对话内容保持原样，只丢掉解不开的密文。
      expect(sent.input.filter((item) => item.type === 'message')).toEqual(
        history.input.filter((item) => item.type === 'message'),
      );
    } finally {
      client?.terminate();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe('Codex Responses search dialect (Issue 8170)', () => {
  afterEach(async () => {
    unregister('session-search');
    await disposeCodexProxy();
  });

  const search = { type: 'web_search', search_context_size: 'low' };
  const ordinaryTool = { type: 'function', name: 'lookup', parameters: { type: 'object' } };
  const payload = {
    model: 'gpt-fixture',
    input: 'Look up the fixture',
    tools: [ordinaryTool, search],
    tool_choice: { type: 'web_search' },
  };
  const rejected = "Invalid JSON data: tools[1].type: unknown variant `web_search`, expected one of `function`, `web_search_preview`, `mcp`";

  // #15403, loopback integration: an actual custom Responses route must send an
  // acceptable first request. The legacy retry cases below cannot detect this.
  it.each([false, true])('completes Agnes search on the first outbound request (frozen=%s)', async frozen => {
    const host = await import('../codex-proxy-host.desktop');
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { getActiveCatalog, setCustomProviders } = await import('../active-catalog.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { clearSessionProvider, setSessionProvider } = await import('../session-provider-store.js');
    const model = 'agnes-3.0-flash';
    const provider = buildUserProvider({ id: 'cprov-agnes-fixture', name: 'Fixture', runtimes: { codex: {
      baseUrl: agnesBase, wireProtocol: 'openai-responses', supportsImageGeneration: frozen, models: [{ id: model, name: model }],
    } } });
    const history = [{ role: 'user', content: 'look up the fixture' }];
    const sent: Record<string, unknown>[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req));
      sent.push(body);
      const accepted = req.url === '/v1/responses' && body.tools[1]?.type === 'web_search_preview'
        && (body.tool_choice?.type !== 'allowed_tools' || body.tool_choice.tools[0]?.type === 'web_search_preview');
      res.writeHead(accepted ? 200 : 400, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(accepted ? { id: 'resp_ok', output: [] } : { error: { message: rejected } }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    try {
      setCustomProviders([provider]);
      setCustomProviderKeyReader(() => 'synthetic-key');
      const routes = deriveCodexCustomProviderRoutes(getActiveCatalog()).filter(r => r.providerId === provider.id);
      if (frozen) expect(routes).toHaveLength(1);
      registerComposed('session-search', 'thread-search', '');
      setSessionProvider('session-search', provider.id);
      if (frozen) await host.ensureCodexCustomContextProxyReady('agnes-frozen', 'env-key', routes);
      else await ensureCodexProxyReady();
      const url = frozen ? host.getCodexCustomContextProxyEndpoint('agnes-frozen') + '/_cindy/custom-provider/' + routes[0]!.routeId + '/responses'
        : getCodexProxyEndpoint() + '/v1/responses';
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-search' },
        body: JSON.stringify({ ...payload, input: history, model }) });
      expect(await response.text()).toContain('resp_ok');
      expect(response.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ model, input: history, tools: [ordinaryTool, { ...search, type: 'web_search_preview' }],
        tool_choice: { type: 'web_search_preview' } });
      const plain = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-search' },
        body: JSON.stringify({ ...payload, input: 'hello', model, tool_choice: 'none', tools: [ordinaryTool, { ...search, filters: {} }] }) });
      expect(await plain.text()).toContain('resp_ok');
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ input: 'hello', tool_choice: 'none', tools: [ordinaryTool, { ...search, filters: {}, type: 'web_search_preview' }] });
      // A restricted declaration negotiates the dialect. Its allowlist must
      // select the same tool on retry without widening the domain filter.
      const restricted = { ...search, filters: { allowed_domains: ['example.org'] } };
      const choice = { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] };
      const negotiated = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-search' },
        body: JSON.stringify({ model, input: history, tools: [ordinaryTool, restricted], tool_choice: choice }) });
      expect(await negotiated.text()).toContain('resp_ok');
      expect(sent).toHaveLength(4);
      expect(sent[2]).toMatchObject({ input: history, tools: [ordinaryTool, restricted], tool_choice: choice });
      expect(sent[3]).toMatchObject({ input: history, tools: [ordinaryTool, { ...restricted, type: 'web_search_preview' }],
        tool_choice: { ...choice, tools: [{ type: 'web_search_preview' }] } });
    } finally {
      clearSessionProvider('session-search');
      if (frozen) await host.releaseCodexCustomContextProxy('agnes-frozen');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it.each([
    ['legacy', 200, 2],
    ['modern', 200, 1],
    ['unsupported', 400, 1],
    ['rejected again', 400, 2],
  ] as const)('uses one explicit retry for %s', async (dialect, expectedStatus, requestCount) => {
    const sent: typeof payload[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as typeof payload;
      sent.push(body);
      const accepted = dialect === 'modern' || (dialect === 'legacy'
        && body.tools[1]?.type === 'web_search_preview' && body.tool_choice.type === 'web_search_preview');
      res.writeHead(accepted ? 200 : 400, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(accepted ? { id: 'resp_ok', output: [] } : {
        error: {
          code: 'json_parse_error',
          message: dialect === 'unsupported' ? rejected.replace(', `web_search_preview`', '') : rejected,
        },
      }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    try {
      setCodexProxyAuthInjection('oauth-bearer');
      await ensureCodexProxyReady();
      registerComposed('session-search', 'thread-search', 'PRODUCT_PROMPT');
      expect((await postReplay(payload, 'thread-search')).status).toBe(expectedStatus);
      expect(sent).toHaveLength(requestCount);
      expect(sent[0]!.tools).toEqual(payload.tools);
      expect(sent[0]!.tool_choice).toEqual(payload.tool_choice);
      if (requestCount === 2) {
        expect(sent[1]).toEqual({
          ...sent[0],
          tools: [ordinaryTool, { ...search, type: 'web_search_preview' }],
          tool_choice: { type: 'web_search_preview' },
        });
      }
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });
});

// #9928: real host and loopback proxy. A WS rejection followed by a missing-ID
// HTTP 404 must preserve the user's choice when the next error names ciphertext.
it.each([true, false])('handles DeepSeek reasoning replay with silent encrypted retry enabled=%s', async (enabled) => {
  const error = {
    type: 'error', status: 400,
    error: {
      code: 'unsupported_parameter', param: 'input',
      message: 'This request does not support user-supplied input item IDs.',
    },
  };
  const stale = { type: 'item_reference', id: 'rs_deepseek' };
  const sealed = { type: 'reasoning', id: 'rs_deepseek_sealed', encrypted_content: 'opaque-foreign', summary: [] };
  const message = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] };
  const invalidEncrypted = {
    error: {
      code: 'invalid_encrypted_content',
      message: 'The encrypted content for item rs_deepseek_sealed could not be verified. Reason: Encrypted content could not be decrypted or parsed.',
    },
  };
  const replay = { model: 'gpt-6.2-sol', store: false, input: [stale, sealed, message] };
  const forwarded: unknown[] = [];
  const upstream = createServer(async (req, res) => {
    const { input } = JSON.parse(await readBody(req)) as { input: Array<{ id?: string }> };
    forwarded.push(input);
    const hasStale = input.some((item) => item.id === stale.id);
    const hasSealed = input.some((item) => item.id === sealed.id);
    res.writeHead(hasStale ? 404 : hasSealed ? 400 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(hasStale ? {
      error: { message: "Item with id 'rs_deepseek' not found. Items are not persisted when `store` is set to false." },
    } : hasSealed ? invalidEncrypted : { output: [] }));
  });
  const wsUpstream = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => wsUpstream.handleUpgrade(req, socket, head, (ws) => {
    ws.once('message', () => ws.send(JSON.stringify(error)));
  }));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const clients: WebSocket[] = [];
  try {
    silentEncryptedRetry.enabled = enabled;
    setCodexProxyAuthInjection('oauth-bearer');
    await ensureCodexProxyReady();
    registerComposed('session-resume', 'thread-resume', 'PRODUCT_PROMPT');
    const connect = () => {
      const url = getCodexProxyEndpoint()!.replace(/^http/, 'ws') + '/v1/responses';
      const client = new WebSocket(url, { headers: { 'thread-id': 'thread-resume' } });
      clients.push(client);
      return client;
    };
    const socket = connect();
    await once(socket, 'open');
    const rejection = once(socket, 'message');
    socket.send(JSON.stringify(replay));
    const [frame] = await rejection;
    expect(JSON.parse(frame.toString())).toEqual(error);
    const closed = once(socket, 'close');
    expect(armCodexHttpRecovery({
      sessionId: 'session-resume', threadId: 'thread-resume', message: 'Bad request',
      additionalDetails: frame.toString(),
    })).toBe('responses_input_item_ids_unsupported');
    await closed;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const retry = connect();
      retry.once('open', () => reject(new Error('expected HTTP fallback')));
      retry.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
      retry.once('error', reject);
    });
    expect(status).toBe(426);
    const result = await postReplay(replay, 'thread-resume');
    expect(result).toEqual(enabled
      ? { status: 200, body: JSON.stringify({ output: [] }) }
      : { status: 400, body: JSON.stringify(invalidEncrypted) });
    expect(forwarded).toEqual(enabled
      ? [[stale, sealed, message], [sealed, message], [message]]
      : [[stale, sealed, message], [sealed, message]]);
  } finally {
    silentEncryptedRetry.enabled = true;
    for (const client of clients) client.terminate();
    unregister('session-resume');
    await disposeCodexProxy();
    wsUpstream.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

const BRIDGED_REASONING = {
  type: 'reasoning', id: 'rs_bridge', summary: [], encrypted_content: 'cindy-pi-history-v1:e30=',
};

it('sends a complete stateless OAuth HTTP replay without foreign reasoning on the first request', async () => {
  const stale = { type: 'reasoning', id: 'rs_stale', summary: [{ type: 'summary_text', text: 'private' }] };
  const staleRef = { type: 'item_reference', id: stale.id };
  const bridgedRef = { type: 'item_reference', id: BRIDGED_REASONING.id };
  const native = { type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'gAAAA-openai' };
  const nativeRef = { type: 'item_reference', id: native.id };
  const report = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Inspection complete.' }] };
  const legacyReport = { ...report, id: 'chatcmpl_legacy_msg_0' };
  const foreign = { ...BRIDGED_REASONING, id: 'provider_reasoning_0' };
  const foreignRef = { type: 'item_reference', id: foreign.id };
  const toolCall = { type: 'function_call', call_id: 'call_inspect', name: 'inspect', arguments: '{}' };
  const toolResult = { type: 'function_call_output', call_id: 'call_inspect', output: '8 workers' };
  const compacted = { type: 'compaction', encrypted_content: 'gAAAA-compact' };
  const input = [stale, staleRef, BRIDGED_REASONING, bridgedRef, native, nativeRef, toolCall, toolResult, report, compacted];
  const sent: Array<{ input: unknown[] }> = [];
  const upstream = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    sent.push(body);
    if (body.input.some((item: { id?: string }) => item.id === legacyReport.id)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: {
        message: `Invalid 'input[0].id': '${legacyReport.id}'. Expected an ID that begins with 'msg'.`,
      } }));
      return;
    }
    const isCompleteReplay = body.store === false && body.previous_response_id == null && body.conversation == null;
    const rejectsReplay = isCompleteReplay && body.input.some((item: { id?: string }) =>
      item.id === stale.id || item.id === BRIDGED_REASONING.id || item.id === foreign.id);
    res.writeHead(rejectsReplay ? 400 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ output: [] }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  try {
    setCodexProxyAuthInjection('oauth-bearer');
    await ensureCodexProxyReady();
    registerComposed('session-isolation', 'thread-isolation', 'PRODUCT_PROMPT');
    const body = { model: 'gpt-6.2-sol', store: false, input };
    expect((await postReplay(body, 'thread-isolation')).status).toBe(200);
    expect(sent.map(request => request.input)).toEqual([[native, nativeRef, toolCall, toolResult, report, compacted]]);
    const linked = [
      { ...body, previous_response_id: 'resp_persisted' },
      { ...body, conversation: 'conv_persisted' },
      { ...body, store: true },
    ];
    for (const request of linked) {
      expect((await postReplay(request, 'thread-isolation')).status).toBe(200);
    }
    expect(sent.slice(1).map(request => request.input)).toEqual(linked.map(request => request.input));

    // Activate real item-ID recovery before replaying noncanonical reasoning and its reference.
    const recoveryStart = sent.length;
    expect((await postReplay({ ...body, store: true, input: [legacyReport] }, 'thread-isolation')).status).toBe(200);
    expect(sent.slice(recoveryStart).map(request => request.input)).toEqual([[legacyReport], [report]]);

    const replayStart = sent.length;
    const activeReplay = { ...body, input: [foreign, foreignRef, native, nativeRef, legacyReport] };
    expect((await postReplay(activeReplay, 'thread-isolation')).status).toBe(200);
    expect(sent.slice(replayStart).map(request => request.input)).toEqual([[native, nativeRef, report]]);
  } finally {
    unregister('session-isolation');
    await disposeCodexProxy();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('strips unverifiable unencrypted reasoning on full OAuth WebSocket replay and recovers unsupported_persisted_item_context via HTTP fallback', async () => {
  const rustponsesError = {
    type: 'error',
    status: 400,
    error: {
      message: 'Persisted response contains hosted-tool, compaction, or unverifiable hidden reasoning state that Rustponses cannot replay. Start a new response or use the Python Responses service for this continuation.',
      type: 'invalid_request_error',
      param: 'previous_response_id',
      code: 'unsupported_persisted_item_context',
    },
  };
  const foreignNullReasoning = { type: 'reasoning', id: 'item_glm_1', summary: [{ type: 'summary_text', text: 'GLM thought' }], content: null, encrypted_content: null };
  const foreignOmittedReasoning = { type: 'reasoning', id: 'item_glm_2', summary: [{ type: 'summary_text', text: 'GLM thought 2' }] };
  const nativeReasoning = { type: 'reasoning', id: 'rs_openai_1', summary: [{ type: 'summary_text', text: 'OpenAI thought' }], encrypted_content: 'gAAA-openai' };
  const userMessage = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] };
  const compaction = { type: 'compaction', encrypted_content: 'compaction-blob' };
  const fullReplay = {
    type: 'response.create',
    model: 'gpt-6.1-sol',
    input: [foreignNullReasoning, foreignOmittedReasoning, BRIDGED_REASONING, nativeReasoning, compaction, userMessage],
  };
  const incrementalContinuation = {
    type: 'response.create',
    model: 'gpt-6.1-sol',
    previous_response_id: 'resp_persisted_1',
    input: [
      foreignOmittedReasoning,
      { type: 'custom_tool_call_output', call_id: 'call_1', output: 'ok' },
    ],
  };

  const wsReceived: unknown[] = [];
  const httpReceived: unknown[] = [];
  const upstream = createServer(async (req, res) => {
    httpReceived.push(JSON.parse(await readBody(req)));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ output: [] }));
  });
  const wsUpstream = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => wsUpstream.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString());
      wsReceived.push(parsed);
      if (parsed.previous_response_id) {
        ws.send(JSON.stringify(rustponsesError));
      } else {
        ws.send(JSON.stringify({ type: 'response.completed', response: { id: 'resp_persisted_1' } }));
      }
    });
  }));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const clients: WebSocket[] = [];
  try {
    setCodexProxyAuthInjection('oauth-bearer');
    await ensureCodexProxyReady();
    registerComposed('session-rustponses', 'thread-rustponses', 'PRODUCT_PROMPT');
    registerComposed('session-sibling', 'thread-sibling', 'PRODUCT_PROMPT');
    const connect = (threadId: string) => {
      const url = getCodexProxyEndpoint()!.replace(/^http/, 'ws') + '/v1/responses';
      const client = new WebSocket(url, { headers: { 'thread-id': threadId } });
      clients.push(client);
      return client;
    };

    const socket = connect('thread-rustponses');
    const sibling = connect('thread-sibling');
    await Promise.all([once(socket, 'open'), once(sibling, 'open')]);

    // Full replay drops incompatible reasoning while preserving native reasoning and compaction.
    const firstReply = once(socket, 'message');
    socket.send(JSON.stringify(fullReplay));
    await firstReply;
    expect(wsReceived[0]).toEqual({
      ...fullReplay,
      input: [nativeReasoning, compaction, userMessage],
    });

    // Incremental frames (with previous_response_id) are left untouched; if Rustponses still rejects them
    // (e.g. due to hosted-tool, compaction, or foreign ciphertext), armCodexHttpRecovery falls back to HTTP.
    const rejection = once(socket, 'message');
    socket.send(JSON.stringify(incrementalContinuation));
    const [frame] = await rejection;
    expect(wsReceived[1]).toEqual(incrementalContinuation);
    expect(JSON.parse(frame.toString())).toEqual(rustponsesError);

    const closed = once(socket, 'close');
    expect(armCodexHttpRecovery({
      sessionId: 'session-rustponses',
      threadId: 'thread-rustponses',
      message: frame.toString(),
    })).toBe('unsupported_persisted_item_context');
    await closed;

    // Next WS upgrade for this thread gets 426 so Codex switches to stateless HTTP; sibling WS stays open.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const retry = connect('thread-rustponses');
      retry.once('open', () => reject(new Error('expected HTTP fallback')));
      retry.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
      retry.once('error', reject);
    });
    expect(status).toBe(426);
    expect(sibling.readyState).toBe(WebSocket.OPEN);

    const httpResult = await postReplay(fullReplay, 'thread-rustponses');
    expect(httpResult).toEqual({ status: 200, body: JSON.stringify({ output: [] }) });
    expect(httpReceived).toHaveLength(1);
  } finally {
    for (const client of clients) client.terminate();
    unregister('session-rustponses');
    unregister('session-sibling');
    await disposeCodexProxy();
    wsUpstream.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
