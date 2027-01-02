import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, providerModelRecord } from '@cindy/model-providers';
import { createResponsesChatHandler } from '@cindy/responses-chat-bridge';
import { createClaudeProviderBridge } from '../claude-provider-bridge.js';
import { invocationModelRecord, probePiProvider } from '../pi-provider-transport.js';

async function streamThrough(handle: (response: ServerResponse) => Promise<unknown>): Promise<string> {
  const server = createServer((_request, response) => {
    void handle(response).catch(() => {
      response.statusCode = 500;
      response.end();
    });
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    expect(response.status).toBe(200);
    return await response.text();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it('streams an Arka model through the BuildItOmi Chat preset adapters', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(preset => preset.id === 'builditomi')!;
  const model = 'arka-1.3-max';
  const key = 'fixture-arka-key';
  const headers = { authorization: `Bearer ${key}` };
  const candidates = [{ id: model, name: model }];
  const pi = preset.runtimes.pi!;
  const codex = preset.runtimes.codex!;
  const claude = preset.runtimes['claude-code']!;
  const provider = buildUserProvider({
    id: 'builditomi-fixture',
    name: preset.name,
    runtimes: {
      pi: { ...pi, models: candidates },
      'claude-code': { ...claude, models: candidates },
    },
  });
  const piRow = invocationModelRecord(provider.models.pi![0], pi.baseUrl, 'openai-completions')!;
  const claudeModel = provider.models['claude-code']![0];
  const claudeRow = claudeModel.api
    ? invocationModelRecord(claudeModel, claude.baseUrl)
    : providerModelRecord(model, claude.baseUrl, claude.wireProtocol);
  const reply = [
    { id: 'chat-fixture', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Arka fixture reply' } }] },
    { id: 'chat-fixture', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ].map(part => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n';
  let requests = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    expect(String(input)).toBe('https://api.builditomi.com/v1/chat/completions');
    const requestHeaders = new Headers(init?.headers);
    expect(requestHeaders.get('authorization')).toBe(headers.authorization);
    expect(requestHeaders.has('x-api-key')).toBe(false);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model, stream: true, messages: expect.any(Array) });
    expect(Object.keys(body)).toEqual(expect.arrayContaining(['model', 'stream', 'messages']));
    expect(Object.keys(body).filter(key => ![
      'model', 'stream', 'messages', 'stream_options', 'max_tokens', 'max_completion_tokens',
      'reasoning_effort', 'thinking', 'temperature', 'tools', 'tool_choice', 'parallel_tool_calls', 'store',
    ].includes(key))).toEqual([]);
    requests++;
    return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
  };

  const piResponse = await probePiProvider({
    row: piRow, providerId: provider.id, catalogPresetId: preset.id, apiKey: key, fetchImpl,
  }, AbortSignal.timeout(5000));
  expect(piResponse.stopReason).toBe('stop');
  expect(piResponse.content).toContainEqual({ type: 'text', text: 'Arka fixture reply' });

  const codexBridge = createResponsesChatHandler({ upstreamBase: codex.baseUrl, buildHeaders: async () => headers }, { fetchImpl });
  const codexResponse = await streamThrough(res => codexBridge.handle({
    parsedBody: { model, input: 'ping', stream: true }, res,
  }));
  expect(codexResponse).toContain('response.completed');
  expect(codexResponse).toContain('Arka fixture reply');

  const claudeBridge = createClaudeProviderBridge({
    url: `${claude.baseUrl}/chat/completions`, protocol: 'openai-chat', headers, efforts: claudeModel.efforts,
    ...(claudeRow ? { model: claudeRow, nativeUpstream: claude.baseUrl } : {}),
    providerId: provider.id, catalogPresetId: preset.id, fetchImpl,
  });
  const claudeResponse = await streamThrough(res => claudeBridge.handle({
    parsedBody: { model, stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'ping' }] },
    ctx: { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} }, res,
  }));
  expect(claudeResponse).toContain('message_stop');
  expect(claudeResponse).toContain('Arka fixture reply');
  expect(requests).toBe(3);
});
