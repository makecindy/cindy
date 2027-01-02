import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isUnsupportedResponsesImageErrorPayload } from '@cindy/responses-chat-bridge';
import { BUNDLED_CATALOG, PROVIDER_MODEL_CATALOG, buildUserProvider, providerModelRecord } from '@cindy/model-providers';
import { invocationModelRecord, NATIVE_BRIDGE_SESSION_HEADER } from '../pi-provider-transport.js';
import { claudeProviderReasoningNamespace, createClaudeProviderBridge } from '../claude-provider-bridge.js';

async function runBridge(
  protocol: 'openai-chat' | 'openai-responses',
  stream: boolean,
  upstream: string,
  onRequest: (url: string, init?: RequestInit) => void,
  extras: Partial<Parameters<typeof createClaudeProviderBridge>[0]> = {},
  effort = 'high',
  fast = false,
  inboundHeaders: Record<string, string> = {},
  requestBody: Record<string, unknown> = {},
) {
  const handler = createClaudeProviderBridge({
    url: `https://supplier.example/v1/${protocol === 'openai-chat' ? 'chat/completions' : 'responses'}`,
    protocol, headers: { authorization: 'Bearer fixture-supplier-key', 'x-api-key': 'fixture-supplier-key' },
    efforts: ['low', 'medium', 'high'], capabilities: { imageInput: 'image_url', reasoningField: 'reasoning_effort' },
    fetchImpl: async (url, init) => {
      onRequest(String(url), init);
      return new Response(upstream, { headers: { 'content-type': 'text/event-stream' } });
    },
    ...extras,
  });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      void handler.handle({ parsedBody: JSON.parse(Buffer.concat(chunks).toString()),
        ctx: { reqId: 1, method: 'POST', url: req.url!, headers: inboundHeaders }, res,
        prefs: { reasoningEffort: effort, fast },
      }).catch(() => { res.statusCode = 500; res.end(); });
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-claude-subscription' },
      body: JSON.stringify({ model: 'test-model', stream, max_tokens: 8192,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }],
        ...requestBody,
      }),
    });
    return { status: response.status, body: await response.text() };
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
const chatStream = [
  { id: 'chat-fixture', model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' } }] },
  { id: 'chat-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3 } },
].map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n';

describe('Claude Code custom provider translation', () => {
  const message = 'The parameter `input` specified in the request are not valid: Invalid input: Maximum of 1000 items allowed in input. Request id: req-synthetic-1';
  it.each([
    JSON.stringify({ code: 'InvalidParameter', message, param: '', type: 'BadRequest' }),
    JSON.stringify({ message: 'Gateway - ' + JSON.stringify({ error: { message } }) }),
    JSON.stringify({ error: { message: JSON.stringify({ detail: message }) } }),
    'InvalidParameter: ' + message,
  ])('recognizes the gateway input parameter limit without logging the request id (%#)', async body => {
    const events: unknown[] = [];
    const messages = Array.from({ length: 1301 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'hello' }));
    const result = await runBridge('openai-responses', true, '', () => {}, {
      onDiagnostic: event => events.push(event),
      fetchImpl: async () => new Response(body, { status: 400 }),
    }, 'max', false, {}, { model: 'tongyi/deepseek-v4.1-flash-1214', messages });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body).error.message).toBe(body);
    expect(events).toEqual([{ event: 'upstream-http-error', status: 400, reason: 'input-item-limit', inputItemCount: 1301 }]);
  });

  it.each([
    ['limit', 400, { event: 'upstream-http-error', status: 400, reason: 'input-item-limit', inputItemCount: 1 }],
    ['echo', 400, { event: 'upstream-http-error', status: 400, reason: 'unknown', inputItemCount: 1 }],
    ['text', 400, { event: 'upstream-http-error', status: 400, reason: 'unknown', inputItemCount: 1 }],
    ['request', 502, { event: 'upstream-request-failed' }],
    ['stream', 200, { event: 'upstream-stream-failed' }],
    ['chat-stream', 200, { event: 'upstream-stream-failed' }],
  ] as const)('emits only structured diagnostics for %s failures', async (kind, status, expected) => {
    const events: unknown[][] = [];
    const secret = 'private upstream echo';
    const result = await runBridge(kind === 'chat-stream' ? 'openai-chat' : 'openai-responses', true, '', () => {}, {
      onDiagnostic: (...args: unknown[]) => events.push(args),
      fetchImpl: async (url, init) => {
        if (kind === 'request') new Request(url, { ...init, headers: { [secret]: secret } });
        if (kind === 'stream' || kind === 'chat-stream') {
          return new Response(new ReadableStream({ pull(controller) { controller.error(new Error(secret)); } }), {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response(kind === 'text' ? secret : JSON.stringify({ error: {
          type: secret, code: secret,
          message: kind === 'limit' ? 'Invalid input: Maximum of 2048 items allowed in input.' : secret,
        } }), { status: 400 });
      },
    });
    expect(result.status).toBe(status);
    expect(events).toEqual([[expected]]);
  });

  it.each([
    ['invalid_tool_call', true], ['incomplete_tool_call', true],
    ['invalid_tool_call', false], ['incomplete_tool_call', false],
  ] as const)('preserves the safe %s diagnostic through Claude Messages (stream=%s)', async (code, stream) => {
    const body = { error: { code, type: 'server_error', message: 'private-provider-diagnostic-fixture' } };
    const later = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'late-tool', function: {
      name: 'should_not_run', arguments: '{}' } }] } }] };
    const frames = [body, later].map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('') + 'data: [DONE]\n\n';
    let requests = 0;
    const result = await runBridge('openai-chat', stream, frames, () => { requests++; });
    expect(requests).toBe(1);
    expect(result.status).toBe(stream ? 200 : 502);
    const error = stream ? result.body.split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'error')?.error
      : JSON.parse(result.body).error;
    expect(error?.type).toBe('api_error');
    expect(error?.message).toContain('[' + code + ']');
    expect(error?.message).not.toContain('upstream_stream_error');
    expect(result.body).not.toMatch(/private-provider-diagnostic-fixture|should_not_run|late-tool|tool_use|message_stop/);
  });

  it('does not recognize terminal error codes inside ordinary content or successful tool arguments', async () => {
    const frames = [
      { choices: [{ delta: { content: 'literal invalid_tool_call' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'lookup_1',
        type: 'function', function: { name: 'lookup', arguments: '{"value":"incomplete_tool_call"}' } }] },
        finish_reason: 'tool_calls' }] },
    ].map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
    let requests = 0;
    const result = await runBridge('openai-chat', false, frames, () => { requests++; }, {}, 'high', false, {}, {
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { value: { type: 'string' } } } }],
    });
    expect(requests).toBe(1);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ stop_reason: 'tool_use', content: [
      { type: 'text', text: 'literal invalid_tool_call' },
      { type: 'tool_use', name: 'lookup', input: { value: 'incomplete_tool_call' } },
    ] });
  });

  it.each([true, false])('does not replay an earlier valid tool on a terminal error (stream=%s)', async (stream) => {
    const tool = { index: 0, id: 'earlier_call', type: 'function',
      function: { name: 'lookup', arguments: '{"value":"one"}' } };
    const frames = [
      { choices: [{ delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] },
      { error: { code: 'incomplete_tool_call', message: 'private-provider-diagnostic-fixture' } },
      { choices: [{ delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] },
    ].map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
    let requests = 0;
    const result = await runBridge('openai-chat', stream, frames, () => { requests++; }, {}, 'high', false, {}, {
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { value: { type: 'string' } } } }],
    });
    expect(requests).toBe(1);
    expect(result.body).toContain('[incomplete_tool_call]');
    expect(result.body).not.toMatch(/private-provider-diagnostic-fixture|message_stop/);
    if (!stream) {
      expect(result.status).toBe(502);
      expect(JSON.parse(result.body).type).toBe('error');
      expect(result.body).not.toContain('earlier_call');
      return;
    }
    const events = result.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(events.filter(event => event.type === 'content_block_start' && event.content_block.type === 'tool_use'))
      .toHaveLength(1);
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    expect(events.at(-1).type).toBe('error');
  });

  it('does not expose unrecognized provider errors through Claude Messages', async () => {
    const body = { error: { code: 'private-other-code', message: 'invalid_tool_call private-provider-diagnostic-fixture' } };
    const result = await runBridge('openai-chat', true, 'data: ' + JSON.stringify(body) + '\n\n', () => {});
    expect(result.body).toContain('Upstream chat stream failed');
    expect(result.body).not.toMatch(/private-other-code|private-provider-diagnostic-fixture/);
  });

  it.each([
    ['aliyun-bailian-token-plan-cn', 'low'],
    ['aliyun-bailian-token-plan-cn', 'high'],
    ['aliyun-bailian-token-plan-cn', 'max'],
    ['aliyun-bailian-token-plan-team-cn', 'low'],
    ['aliyun-bailian-token-plan-team-cn', 'high'],
    ['aliyun-bailian-token-plan-team-cn', 'max'],
  ].flatMap(([providerId, effort]) =>
    ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214'].map(modelId => [providerId, effort, modelId] as const),
  ))('preserves %s reasoning and tools at %s for %s through the native Chat bridge', async (providerId, effort, modelId) => {
    const wireEffort = modelId === 'deepseek-v4.1-flash-1214' && effort === 'low' ? 'high' : effort;
    const base = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const model = providerModelRecord(modelId, base, 'openai-chat')!;
    expect(model.execution.pi.compat).toMatchObject({ thinkingFormat: 'qwen', supportsReasoningEffort: true });
    const extras = {
      url: base + '/chat/completions', model, providerId, nativeUpstream: base,
      efforts: model.efforts!, capabilities: { reasoningField: 'enable_thinking' as const },
    };
    const frames = (deltas: unknown[], stop: string) => [...deltas.map(delta => ({
      id: 'bailian-fixture', model: model.id, choices: [{ index: 0, delta }],
    })), { id: 'bailian-fixture', choices: [{ index: 0, delta: {}, finish_reason: stop }],
      usage: { prompt_tokens: 12, completion_tokens: 8 } },
    ].map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
    const sent: Record<string, unknown>[] = [];
    const capture = (url: string, init?: RequestInit) => {
      expect(url).toBe(base + '/chat/completions');
      sent.push(JSON.parse(String(init?.body)));
    };
    const user = { role: 'user', content: 'Look up fixture' };
    const body = {
      model: model.id, messages: [user], thinking: { type: 'adaptive', display: 'summarized' },
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
    };
    const first = await runBridge('openai-chat', false, frames([
      { role: 'assistant', reasoning_content: 'fixture thought' },
      { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"key":"demo"}' } }] },
    ], 'tool_calls'), capture, extras, effort, false, {}, body);
    expect(first.status).toBe(200);
    const result = JSON.parse(first.body);
    expect(result).toMatchObject({ stop_reason: 'tool_use', content: expect.arrayContaining([
      expect.objectContaining({ type: 'thinking', thinking: 'fixture thought' }),
      expect.objectContaining({ type: 'tool_use', name: 'lookup', input: { key: 'demo' } }),
      expect.objectContaining({ type: 'redacted_thinking', data: expect.any(String) }),
    ]) });
    const tool = result.content.find((block: { type: string }) => block.type === 'tool_use');
    const second = await runBridge('openai-chat', true, frames([
      { role: 'assistant', reasoning_content: 'second thought' }, { content: 'done' },
    ], 'stop'), capture, extras, effort, false, {}, {
      ...body, messages: [user, { role: 'assistant', content: result.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: 'fixture result' }] }],
    });
    expect(second.status).toBe(200);
    expect(second.body).toContain('second thought');
    expect(second.body).toContain('done');
    expect(second.body).toContain('message_stop');
    expect(sent).toHaveLength(2);
    for (const request of sent) expect(request).toMatchObject({ model: model.id, stream: true, reasoning_effort: wireEffort, enable_thinking: true });
    expect(sent[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', reasoning_content: 'fixture thought', tool_calls: [
        expect.objectContaining({ id: tool.id, function: { name: 'lookup', arguments: '{"key":"demo"}' } }),
      ] }),
      expect.objectContaining({ role: 'tool', tool_call_id: tool.id, content: 'fixture result' }),
    ]));
  });

  it('distinguishes local image rejection from a failed gateway connection', async () => {
    let requests = 0;
    const disconnected = () => { requests++; throw new TypeError('fetch failed'); };
    const rejected = await runBridge('openai-chat', true, '', disconnected, { capabilities: {} });
    expect(rejected.status).toBe(400);
    expect(JSON.parse(rejected.body)).toMatchObject({ type: 'error', error: {
      type: 'invalid_request_error', code: 'unsupported_feature', feature: "input content part 'input_image'",
      message: expect.stringMatching(/remove the image/i),
    } });
    expect(requests).toBe(0);
    expect(isUnsupportedResponsesImageErrorPayload(rejected.body)).toBe(true);
    const failed = await runBridge('openai-chat', true, '', disconnected);
    expect(failed.status).toBe(502);
    expect(JSON.parse(failed.body).error.type).toBe('api_error');
    expect(requests).toBe(1);
  });

  it('round-trips Carbon tools through the Claude Messages bridge with Copilot IDE identity', async () => {
    const upstream = 'https://api.business.githubcopilot.com';
    const provider = buildUserProvider({ id: 'copilot-carbon', name: 'Copilot', runtimes: { 'claude-code': {
      baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot',
      models: [{ id: 'gemini-4-carbon', name: 'Carbon' }],
    } } });
    const model = invocationModelRecord(provider.models['claude-code']![0], 'https://api.individual.githubcopilot.com')!;
    const frames = [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'carbon-call',
        type: 'function', function: { name: 'lookup', arguments: '{"key":"fixture"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
    const messages: unknown[] = [{ role: 'user', content: 'Look up fixture' }];
    const requests: Record<string, any>[] = [];
    const onRequest = (url: string, init?: RequestInit) => {
      expect(url).toBe(`${upstream}/chat/completions`);
      const headers = new Headers(init?.headers);
      expect(headers.get('copilot-integration-id')).toBe('vscode-chat');
      expect(headers.get('editor-version')).toBe(model.execution.pi.headers!['Editor-Version']);
      expect(headers.get('authorization')).toBe('Bearer fixture-supplier-key');
      expect(headers.has('x-api-key')).toBe(false);
      expect(JSON.stringify([...headers])).not.toContain('fixture-claude-subscription');
      const body = JSON.parse(String(init?.body));
      expect(body.reasoning_effort).toBe('high');
      expect(body).not.toHaveProperty('store');
      requests.push(body);
    };
    const extras = { model, providerId: provider.id, nativeUpstream: upstream };
    const body = { model: model.id, system: 'Use lookup', messages,
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }] };
    const first = await runBridge('openai-chat', false, frames, onRequest, extras, 'high', false, {}, body);
    expect(first.status).toBe(200);
    const result = JSON.parse(first.body);
    expect(result).toMatchObject({ stop_reason: 'tool_use', content: [expect.objectContaining({ type: 'tool_use', name: 'lookup', input: { key: 'fixture' } })] });
    const call = result.content.find((item: { type: string }) => item.type === 'tool_use');
    const second = await runBridge('openai-chat', false, chatStream, onRequest, extras, 'high', false, {}, {
      ...body, messages: [...messages, { role: 'assistant', content: [call] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'fixture result' }] }],
    });
    expect(second.status).toBe(200);
    expect(JSON.parse(second.body)).toMatchObject({ content: [{ type: 'text', text: 'Hello' }] });
    expect(requests[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', content: 'fixture result' }));
  });

  it.each(['openai-chat', 'openai-responses'] as const)(
    'reconciles saved effort against current capabilities before %s forwarding', async protocol => {
      const sent: unknown[] = [];
      for (const efforts of [['high', 'max'], ['high'], [], ['high', 'max']] as const) {
        await runBridge(protocol, true, chatStream, (_url, init) => {
          const request = JSON.parse(String(init?.body));
          sent.push(protocol === 'openai-chat' ? request.reasoning_effort : request.reasoning?.effort);
        }, { efforts }, 'max');
      }
      expect(sent).toEqual(['max', 'high', undefined, 'max']);
    },
  );

  it.each([true, false])('translates chat requests and replies with streaming=%s', async stream => {
    const result = await runBridge('openai-chat', stream, chatStream, (url, init) => {
      expect(url).toBe('https://supplier.example/v1/chat/completions');
      const request = JSON.parse(String(init?.body));
      expect(request).toMatchObject({ model: 'test-model', reasoning_effort: 'high', stream: true });
      expect(JSON.stringify(request.messages)).toContain('data:image/png;base64,AAAA');
      expect(init?.headers).toMatchObject({ authorization: 'Bearer fixture-supplier-key' });
      expect(JSON.stringify(init?.headers)).not.toContain('fixture-claude-subscription');
      expect(JSON.stringify(init?.headers)).not.toContain('x-api-key');
    });
    expect(result.status).toBe(200);
    if (stream) { expect(result.body).toContain('message_stop'); expect(result.body).toContain('Hello'); }
    else expect(JSON.parse(result.body)).toMatchObject({ type: 'message', content: [{ type: 'text', text: 'Hello' }] });
  });

  it('keeps Cloudflare header-only credentials on the native Claude bridge', async () => {
    const original = PROVIDER_MODEL_CATALOG.providers['cloudflare-ai-gateway'].find(row => row.execution.pi.api === 'openai-completions')!;
    const row = { ...original, upstream: original.upstream.replace('{CLOUDFLARE_ACCOUNT_ID}', 'fixture-account').replace('{CLOUDFLARE_GATEWAY_ID}', 'fixture-gateway') };
    let sent: Headers | undefined;
    const result = await runBridge('openai-chat', true, chatStream, (url, init) => {
      sent = new Headers(init?.headers as HeadersInit);
    }, {
      headers: { 'cf-aig-authorization': 'Bearer header-only-key' },
      model: row,
    });
    expect(result.status).toBe(200);
    expect(sent?.get('cf-aig-authorization')).toBe('Bearer header-only-key');
    expect(sent?.get('authorization')).toBeNull();
  });

  it('retries once with the mid-conversation system hoisted when the upstream rejects it', async () => {
    const sent: unknown[][] = [];
    const googleOrderError = JSON.stringify({
      error: {
        message: JSON.stringify({
          error: {
            message: "'system messages are only supported at the beginning of the conversation' functionality not supported.",
            type: 'AI_UnsupportedFunctionalityError',
          },
        }),
        type: 'invalid_request_error',
      },
    });
    const handler = createClaudeProviderBridge({
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      protocol: 'openai-chat',
      headers: { authorization: 'Bearer fixture-supplier-key' },
      efforts: ['low', 'medium', 'high'],
      capabilities: { reasoningField: 'reasoning_effort' },
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        sent.push(request.messages);
        if (sent.length === 1) return new Response(googleOrderError, { status: 400 });
        return new Response(chatStream, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        void handler.handle({ parsedBody: JSON.parse(Buffer.concat(chunks).toString()),
          ctx: { reqId: 1, method: 'POST', url: req.url!, headers: {} }, res,
        }).catch(() => { res.statusCode = 500; res.end(); });
      });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-claude-subscription' },
        body: JSON.stringify({ model: 'google/gemini-3.8-flash', stream: true, max_tokens: 8192,
          system: 'You are an interactive agent.',
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'system-reminder: context' }] },
            { role: 'system', content: [{ type: 'text', text: 'Available agent types for the Agent tool' }] },
            { role: 'user', content: [{ type: 'text', text: '继续' }] },
          ],
        }),
      });
      expect(await response.text()).toContain('message_stop');
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual([
      { role: 'system', content: 'You are an interactive agent.\n\nAvailable agent types for the Agent tool' },
      { role: 'user', content: 'system-reminder: context' },
      { role: 'user', content: '继续' },
    ]);
    expect(sent[0]).toContainEqual({ role: 'system', content: 'Available agent types for the Agent tool' });
  });

  it('keeps encrypted reasoning state private to a connection, not a shared URL', () => {
    const url = 'https://openrouter.ai/api/v1/chat/completions';
    expect(claudeProviderReasoningNamespace(url, 'custom:openrouter-a'))
      .not.toBe(claudeProviderReasoningNamespace(url, 'custom:openrouter-b'));
    expect(claudeProviderReasoningNamespace(url, 'custom:openrouter-a'))
      .not.toBe(claudeProviderReasoningNamespace(url));
  });
});


it.each(['openai-chat', 'openai-responses'] as const)('sends Fast only when enabled and supported on %s', async protocol => {
  for (const supported of [true, false, undefined]) for (const fast of [true, false]) {
    let body: Record<string, unknown> | undefined;
    await runBridge(protocol, true, chatStream, (_url, init) => { body = JSON.parse(String(init?.body)); },
      { supportsFastMode: supported }, 'high', fast);
    expect(body?.service_tier).toBe(supported && fast ? 'priority' : undefined);
  }
});

it('honors custom Chat output budgets when the model declares none', async () => {
  const provider = buildUserProvider({ id: 'output-budget-claude', name: 'Custom Chat', runtimes: {
    'claude-code': { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-chat', models: [
      { id: 'private-chat-alias', name: 'Private Chat', contextWindow: 1_000_000 },
      { id: 'bounded-chat-alias', name: 'Bounded', contextWindow: 1_000_000, maxOutputTokens: 8_192 },
    ] },
  } });
  for (const model of provider.models['claude-code']!) model.api = 'openai-completions';
  const unbounded = invocationModelRecord(provider.models['claude-code']![0], 'https://supplier.example/v1')!;
  const bounded = invocationModelRecord(provider.models['claude-code']![1], 'https://supplier.example/v1')!;
  expect(unbounded.maxOutput).toBeUndefined();
  const sent: Record<string, unknown>[] = [];
  const capture = (_url: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); };
  const extras = { model: unbounded, providerId: provider.id, nativeUpstream: 'https://supplier.example/v1' };
  const withBudget = await runBridge('openai-chat', true, chatStream, capture, extras, 'high', false, {}, { max_tokens: 8192 });
  expect(withBudget.status).toBe(200);
  const withoutBudget = await runBridge('openai-chat', true, chatStream, capture, extras, 'high', false, {}, { max_tokens: undefined });
  expect(withoutBudget.status).toBe(200);
  const boundedResult = await runBridge('openai-chat', true, chatStream, capture, {
    model: bounded, providerId: provider.id, nativeUpstream: 'https://supplier.example/v1',
  }, 'high', false, {}, { max_tokens: 8192 });
  expect(boundedResult.status).toBe(200);
  expect(sent[0].max_tokens ?? sent[0].max_completion_tokens).toBe(8192);
  expect(sent[1]).not.toHaveProperty('max_tokens');
  expect(sent[1]).not.toHaveProperty('max_completion_tokens');
  expect(sent[2].max_tokens ?? sent[2].max_completion_tokens).toBe(8192);
});

describe('OpenCode Go session identity through the native Claude bridge (#5325)', () => {
  const upstream = 'https://opencode.ai/zen/go/v1';
  function goRow() {
    const provider = buildUserProvider({ id: 'opencode-go', name: 'OpenCode Go', runtimes: {
      'claude-code': { baseUrl: upstream, wireProtocol: 'openai-chat', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoning: false, reasoningEfforts: [] }] },
    } });
    return invocationModelRecord(provider.models['claude-code']![0], upstream, 'openai-completions')!;
  }
  function goUpstream(seen: Headers[]) {
    return async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers as HeadersInit);
      seen.push(headers);
      if (!headers.get('x-opencode-session')?.trim()) return new Response(JSON.stringify({ error: 'MissingSessionID' }), { status: 400, headers: { 'content-type': 'application/json' } });
      return new Response(chatStream, { headers: { 'content-type': 'text/event-stream' } });
    };
  }

  it('carries the inbound Claude Code session as a stable x-opencode-session on the SDK request', async () => {
    const seen: Headers[] = [];
    const row = goRow();
    const runs = [] as Array<{ status: number; body: string }>;
    for (const inbound of ['cc-session-a', 'cc-session-a', 'cc-session-b']) {
      runs.push(await runBridge('openai-chat', true, chatStream, () => {}, {
        model: row, nativeUpstream: upstream, providerId: 'opencode-go', efforts: [],
        fetchImpl: goUpstream(seen) as typeof fetch,
      }, 'high', false, { 'x-claude-code-session-id': inbound }));
    }
    expect(runs.map(run => run.status)).toEqual([200, 200, 200]);
    expect(runs[0]!.body).toContain('Hello');
    const values = seen.map(headers => headers.get('x-opencode-session'));
    expect(values[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(values[1]).toBe(values[0]);
    expect(values[2]).not.toBe(values[0]);
    for (const headers of seen) {
      expect(headers.get(NATIVE_BRIDGE_SESSION_HEADER)).toBeNull();
      expect(headers.get('x-claude-code-session-id')).toBeNull();
    }
  });

  it('does not leak the internal session carrier to a Responses pass-through upstream', async () => {
    let sent: Headers | undefined;
    const result = await runBridge('openai-responses', true, 'data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[],"usage":{"input_tokens":0,"output_tokens":0}}}\n\n', (_url, init) => {
      sent = new Headers(init?.headers as HeadersInit);
    }, {}, 'high', false, { 'x-claude-code-session-id': 'cc-session-a' });
    expect(result.status).toBe(200);
    expect(sent?.get(NATIVE_BRIDGE_SESSION_HEADER)).toBeNull();
    expect(sent?.get('x-opencode-session')).toBeNull();
  });

  it('sets reasoning_effort to none for GPT-6 Luna Chat tool requests in both native and fallback paths', async () => {
    const provider = buildUserProvider({ id: 'custom-luna', name: 'Custom Luna', runtimes: {
      'claude-code': { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-chat', models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna' }] },
    } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const row = invocationModelRecord(provider.models['claude-code']![0], 'https://supplier.example/v1', 'openai-completions')!;
    expect(row.efforts).toContain('max');
    const requestBody = {
      model: 'gpt-6-luna',
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
    };
    for (const extras of [
      { model: row, nativeUpstream: 'https://supplier.example/v1', efforts: row.efforts },
      { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] as const },
    ]) {
      let sentBody: Record<string, unknown> | undefined;
      const result = await runBridge('openai-chat', true, chatStream, (_url, init) => {
        sentBody = JSON.parse(String(init?.body));
      }, extras, 'max', false, {}, requestBody);
      expect(result.status).toBe(200);
      expect(sentBody?.reasoning_effort).toBe('none');
      expect(sentBody?.tools).toEqual([expect.objectContaining({ type: 'function' })]);
    }
  });
});
