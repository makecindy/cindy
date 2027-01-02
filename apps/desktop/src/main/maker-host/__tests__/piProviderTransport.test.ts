import { describe, expect, it, vi } from 'vitest';
import { classifyCodexError } from '../../../../../../packages/maker-core/src/agents/codex/translator.js';
import { decideProviderGroupFailure } from '../../provider-group/failurePolicy.js';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as bedrockAdapter from '@earendil-works/pi-ai/api/bedrock-converse-stream';
import { SseTranslator } from '@cindy/anthropic-responses-bridge';
import { PROVIDER_MODEL_CATALOG, BUNDLED_CATALOG, buildUserProvider, modelProtocolComparison, parseModelsListResponse, mergeDiscoveredRuntimeModels, providerPresetModelRecord } from '@cindy/model-providers';
import { probePiProvider, createPiProviderFetch, handlePiProviderRequest, hostCredentialEndpointAllowed, invocationModelRecord, nativeBridgeApiKey, NATIVE_ADAPTER_ERROR_BODY_LIMIT, NATIVE_BRIDGE_SESSION_HEADER, readBoundedResponseText, sanitizePiAssistantContent } from '../pi-provider-transport.js';
import { buildRouteDecision } from '../provider-route.js';
import { withCopilotForwardHeaders } from '../copilot-account-url.js';

vi.mock('@earendil-works/pi-ai/api/openai-completions', async (importOriginal) => ({
  ...await importOriginal<typeof import('@earendil-works/pi-ai/api/openai-completions')>(),
}));
vi.mock('@earendil-works/pi-ai/api/bedrock-converse-stream', async importOriginal => ({
  ...await importOriginal<typeof import('@earendil-works/pi-ai/api/bedrock-converse-stream')>(),
}));

const reply = [
  { id: 'fixture-reply', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' } }] },
  { id: 'fixture-reply', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2 } },
].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n';

describe('Pi-owned transport for Cindy harnesses', () => {
  it('drops empty thinking signatures and whitespace-only text blocks while retaining substantive assistant output', () => {
    expect(sanitizePiAssistantContent([
      { type: 'thinking', thinking: 'stale', thinkingSignature: '' },
      { type: 'text', text: '\n  ' },
      { type: 'text', text: 'keep this' },
    ] as never)).toEqual([{ type: 'text', text: 'keep this' }]);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('round-trips Copilot Carbon text and tools for %s', async agent => {
    const upstream = 'https://api.individual.githubcopilot.com';
    const provider = buildUserProvider({ id: 'copilot-carbon', name: 'Copilot', runtimes: {
      [agent]: { baseUrl: upstream, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot',
        models: [{ id: 'gemini-4-carbon', name: 'Carbon' }] },
    } }, { presets: BUNDLED_CATALOG.presets });
    const model = provider.models[agent]![0];
    const row = invocationModelRecord(model, upstream)!;
    const frames = [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'carbon|call',
        type: 'function', function: { name: 'lookup', arguments: '{"key":"fixture"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
    const requests: Record<string, any>[] = [];
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-copilot-token',
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe(`${upstream}/chat/completions`);
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer fixture-copilot-token');
        expect(headers.get('copilot-integration-id')).toBe('vscode-chat');
        expect(headers.get('editor-version')).toBe(row.execution.pi.headers!['Editor-Version']);
        expect(headers.get('editor-plugin-version')).toBe(row.execution.pi.headers!['Editor-Plugin-Version']);
        const body = JSON.parse(String(init?.body));
        requests.push(body);
        expect(body).toMatchObject({ model: 'gemini-4-carbon', stream: true });
        expect(body).not.toHaveProperty('store');
        expect(body.reasoning_effort).toBe('high');
        expect(body.messages.some((message: { role: string }) => message.role === 'developer')).toBe(false);
        return new Response(requests.length === 1 ? frames : reply, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const input = [{ role: 'user', content: 'Look up fixture' }];
    const options = { model: model.id, instructions: 'Use lookup', stream: true, store: true,
      reasoning: { effort: 'high' }, tools: [{ type: 'function', name: 'lookup', strict: true,
        parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }] };
    const first = await (await send('https://unused.invalid', { body: JSON.stringify({ ...options, input }) })).text();
    const events = first.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const call = events.find(event => event.type === 'response.completed')?.response.output
      .find((item: { type: string }) => item.type === 'function_call');
    expect(call).toMatchObject({ type: 'function_call', call_id: 'carbon|call', name: 'lookup', arguments: '{"key":"fixture"}' });
    expect(requests[0].tools[0].function.strict).toBe(false);
    const second = await (await send('https://unused.invalid', { body: JSON.stringify({ ...options,
      input: [...input, call, { type: 'function_call_output', call_id: call.call_id, output: 'fixture result' }],
    }) })).text();
    expect(requests).toHaveLength(2);
    expect(requests[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'carbon|call', content: 'fixture result' }));
    expect(second).toContain('response.completed');
    expect(second).toContain('Hello');
    expect(second).not.toContain('response.failed');
  });

  it.each([
    [true, false], [true, true], [false, false],
  ])('preserves deferred native tool calls (prefix=%s, text=%s)', async (prefix, text) => {
    const name = 'mcp__cindy_orca__create_worker';
    const row = PROVIDER_MODEL_CATALOG.providers['opencode-go'].find(model => model.id === 'deepseek-v4.1-flash')!;
    const upstream = [
      { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Plan' } }] },
      ...(text ? [{ choices: [{ index: 0, delta: { content: 'Starting.' } }] }] : []),
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'fixture-call', type: 'function',
        function: { name, arguments: '{"label":"fixture"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 5 } },
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n';
    const send = createPiProviderFetch({ row, providerId: 'opencode-go', apiKey: 'fixture-key',
      fetchImpl: async () => new Response(upstream, { headers: { 'content-type': 'text/event-stream' } }) });
    const response = await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, stream: true,
      input: 'fixture', tools: [name, ...(prefix ? [`${name}s`] : [])].map(tool => ({ type: 'function', name: tool,
        parameters: { type: 'object', properties: { label: { type: 'string' } } } })),
    }) });
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6)));
    const translator = new SseTranslator(row.id);
    const anthropic = events.flatMap(event => translator.push(event));
    anthropic.push(...translator.finish());
    const calls = anthropic.filter(event => event.event === 'content_block_start'
      && (event.data.content_block as { type?: string })?.type === 'tool_use');
    expect(calls.map(event => event.data.content_block)).toEqual([
      expect.objectContaining({ type: 'tool_use', name, id: 'fixture-call' }),
    ]);
    const argumentsJson = anthropic.filter(event => event.event === 'content_block_delta'
      && event.data.index === calls[0].data.index)
      .map(event => (event.data.delta as { partial_json?: string })?.partial_json ?? '').join('');
    expect(JSON.parse(argumentsJson)).toEqual({ label: 'fixture' });
    expect(anthropic.find(event => event.event === 'message_delta')?.data.delta)
      .toMatchObject({ stop_reason: 'tool_use' });
    const indices = events.filter(event => event.type === 'response.output_item.added').map(event => event.output_index);
    expect(new Set(indices).size).toBe(indices.length);
  });

  it('keeps message-scoped effort out of an edited Anthropic preset bridge', () => {
    const row = invocationModelRecord({ id: 'claude-opus-5', name: 'Opus', group: 'custom',
      contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
      catalogPresetId: 'anthropic-api', api: 'anthropic-messages' }, 'https://relay.example')!;
    expect(row.execution.pi.compat).not.toHaveProperty('supportsMidConvoEffort');
    expect(row.execution.pi.compat).toMatchObject({ forceAdaptiveThinking: true });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)
  ('serializes the Hinoki %s preset through Bearer Chat without changing the wire model', async agent => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'hinoki')!;
    const runtime = preset.runtimes[agent]!;
    const provider = buildUserProvider({ id: 'hinoki-test', name: 'Hinoki', runtimes: {
      [agent]: { ...runtime, catalogPresetId: preset.id },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const model = provider.models[agent]![0];
    const api = modelProtocolComparison(provider, { [agent]: model }).forAgent(agent)!.outbound!;
    const row = invocationModelRecord(model, model.route?.baseUrl ?? runtime.baseUrl, api)!;
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (url, init) => {
      expect(String(url)).toBe('https://inference.hinoki.security/v1/chat/completions');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'hinoki-offensive', stream: true });
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const output = await (await send('https://unused.invalid', { body: JSON.stringify({
      model: model.id, input: 'Hello', max_output_tokens: 128, stream: true,
    }) })).text();
    expect(output).toContain('response.completed');
    expect(output).not.toContain('response.failed');
  });
  it.each(['deepseek-v4-flash', 'kimi-k3.1-pro', 'glm-5.3'])
  ('sends the OpenHubs %s template through the installed Pi Chat adapter', async id => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'openhubs')!;
    const runtime = preset.runtimes.pi!;
    const provider = buildUserProvider({ id: 'openhubs-test', name: 'OpenHubs', runtimes: { pi: {
      ...runtime, catalogPresetId: preset.id, models: runtime.models.filter(m => m.id === id),
    } } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const model = provider.models.pi![0];
    const row = invocationModelRecord(model, model.route?.baseUrl ?? runtime.baseUrl)!;
    const requests: string[] = [];
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (url, init) => {
      requests.push(String(url));
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: id, stream: true });
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const output = await (await send('https://unused.invalid', { body: JSON.stringify({
      model: id, input: 'Hello', max_output_tokens: 128, stream: true,
    }) })).text();
    expect(requests).toEqual(['https://openhubs.zhidemai.com/v1/chat/completions']);
    expect(output).toContain('response.completed');
    expect(output).not.toContain('response.failed');
  });
  it.each([undefined, { 'x-title': 'Custom app', 'http-referer': 'https://custom.example' }])
  ('retains application attribution through native serialization (%j)', async headers => {
    const upstream = 'https://openrouter.ai/api/v1';
    const row = { id: 'fixture-model', name: 'Fixture', upstream,
      execution: { pi: { api: 'openai-completions' as const,
        headers: { 'HTTP-Referer': 'https://pi.example', 'X-Title': 'pi' } } } };
    let sent = new Headers();
    const send = createPiProviderFetch({ row, providerId: 'router', apiKey: 'fixture-key', headers,
      fetchImpl: async (_url, init) => {
        sent = new Headers(init?.headers);
        return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const output = await (await send('https://unused.invalid', {
      body: JSON.stringify({ model: row.id, input: 'Hello', stream: true }),
    })).text();
    expect(output).toContain('response.completed');
    expect(sent.get('http-referer')).toBe(headers?.['http-referer'] ?? 'https://cindy.app');
    expect(sent.get('x-openrouter-title') ?? sent.get('x-title')).toBe(headers?.['x-title'] ?? 'Cindy');
    expect(sent.get('x-title')).not.toBe('pi');
    expect(sent.get('authorization')).toBe('Bearer fixture-key');
  });
  it.each(['agnes', 'openhubs', 'tokenrhythm', 'command-code'].flatMap(id => (['claude-code', 'pi', 'codex'] as const).map(agent => [id, agent] as const)))
  ('sends %s %s defaults to a single version prefix', async (id, agent) => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === id)!;
    const runtime = preset.runtimes[agent]!;
    const roots: Record<string, string> = {
      agnes: 'https://apihub.agnes-ai.com',
      openhubs: 'https://openhubs.zhidemai.com',
      tokenrhythm: 'https://tokenrhythm.studio',
      'command-code': 'https://api.commandcode.ai/provider',
    };
    const root = roots[id];
    const provider = buildUserProvider({ id: 'agnes-request', name: 'Agnes', runtimes: {
      [agent]: { ...runtime, catalogPresetId: id, models: runtime.models.length ? runtime.models : [{ id: 'vendor/model-fixture', name: 'Simulated account model' }] },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const model = provider.models[agent]![0];
    const api = id === 'command-code'
      ? { 'claude-code': 'anthropic-messages', codex: 'openai-responses', pi: 'openai-completions' } as const
      : undefined;
    const row = invocationModelRecord(model, model.route?.baseUrl ?? runtime.baseUrl, api?.[agent])!;
    expect(row).toBeDefined();
    let destination = '';
    const decision = buildRouteDecision(provider.routing[agent]!, null, agent, 'fixture-key')!;
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', headers: decision.headerOverride, fetchImpl: async (url, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
      expect(JSON.parse(String(init?.body)).model).toBe(model.id);
      destination = String(url);
      const events = [
        { type: 'message_start', message: { id: 'msg-agnes', type: 'message', role: 'assistant', model: model.id, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
        { type: 'message_stop' },
      ];
      return new Response(agent === 'codex'
        ? 'data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}\n\n'
        : agent === 'pi' ? reply : events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
    } });
    const result = await (await send('https://unused.invalid', { body: JSON.stringify({
      model: model.id, input: 'Hello', max_output_tokens: 1024, stream: true,
    }) })).text();
    expect(destination.split('?')[0]).toBe(`${root}/v1/${agent === 'pi' ? 'chat/completions' : agent === 'codex' ? 'responses' : 'messages'}`);
    expect(result).toContain('response.completed');
    expect(result).not.toContain('response.failed');
    expect(runtime.modelsUrl).toBe(`${root}/v1/models`);
  });

  it.each([
    ['k3.1-pro', 'anthropic-messages'],
    ['k3.1-pro', 'openai-responses'],
    ['k3.1-pro', 'openai-completions'],
    ['k3.2-flash', 'anthropic-messages'],
    ['k3.2-flash', 'openai-responses'],
    ['k3.2-flash', 'openai-completions'],
  ] as const)(
    'serializes Kimi V6 %s (%s) through the installed official adapter', async (modelId, api) => {
      const provider = buildUserProvider({ id: 'kimi-v6', name: 'Kimi', runtimes: { codex: {
        baseUrl: 'https://api.kimi.com/coding/v1', catalogPresetId: 'moonshot-kimi-code', wireProtocol: 'openai-chat',
        models: [{ id: modelId, name: modelId, interfaceId: `moonshot-kimi-code-${api}` }],
      } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      const model = provider.models.codex![0];
      const row = invocationModelRecord(model, model.route!.baseUrl)!;
      let sent: Record<string, unknown> | undefined;
      let destination = '';
      const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (url, init) => {
        destination = String(url);
        sent = JSON.parse(String(init?.body));
        const events = [
          { type: 'message_start', message: { id: 'msg-fixture', type: 'message', role: 'assistant', model: modelId, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
          { type: 'message_stop' },
        ];
        const body = api === 'openai-completions' ? reply : api === 'openai-responses'
          ? 'data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}\n\n'
          : events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      } });
      const result = await (await send('https://unused.invalid', { body: JSON.stringify({
        model: model.id, input: 'Hello', max_output_tokens: 1024, stream: true,
      }) })).text();
      expect(destination.split('?')[0]).toBe('https://api.kimi.com/coding' + (api === 'anthropic-messages' ? '/v1/messages' : api === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions'));
      expect(result).toContain('response.completed');
      expect(result).not.toContain('response.failed');
      expect(sent).toMatchObject({ model: modelId });
      expect(Array.isArray(sent?.[api === 'openai-responses' ? 'input' : 'messages'])).toBe(true);
    },
  );

  it.each([true, false, undefined])('sends discovered Sub2API effort and declared Fast (%s) through the native Chat adapter', async supportsFastMode => {
    const upstream = 'https://sub2api.example/custom/v1';
    const models = parseModelsListResponse({ data: [{ id: 'grok-4.7',
      supportsReasoningEffort: true, reasoningEffort: 'high',
      context_window: 272000, max_context_window: 1050000, supports_fast_mode: supportsFastMode,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(value => ({ value, label: value })),
    }] })!;
    const stored = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([], models)));
    const provider = buildUserProvider({ id: 'sub2api', name: 'Sub2API', runtimes: {
      codex: { baseUrl: upstream, wireProtocol: 'openai-chat', models: stored },
    } });
    const row = invocationModelRecord(provider.models.codex![0], upstream, 'openai-completions')!;
    expect(row.contextWindow).toBe(1050000);
    let sent: Record<string, unknown> | undefined;
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (url, init) => {
      expect(String(url)).toBe(`${upstream}/chat/completions`);
      sent = JSON.parse(String(init?.body));
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const response = await send('https://unused.invalid', { body: JSON.stringify({
      model: row.id, input: 'hello', reasoning: { effort: 'xhigh' }, service_tier: 'priority', stream: true,
    }) });
    expect(await response.text()).toContain('response.completed');
    expect(sent).toMatchObject({ model: 'grok-4.7', reasoning_effort: 'xhigh' });
    expect(sent?.service_tier).toBe(supportsFastMode ? 'priority' : undefined);
  });

  it('sends inherited reasoning for a future model through the Responses serializer', async () => {
    const upstream = 'https://relay.example/v1';
    const provider = buildUserProvider({ id: 'future-relay', name: 'Relay', runtimes: {
      codex: { baseUrl: upstream, wireProtocol: 'openai-responses', models:
        mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [{ id: 'gpt-9-sol' }] })!) },
    } });
    const row = invocationModelRecord(provider.models.codex![0], upstream, 'openai-responses')!;
    let sent: Record<string, unknown> | undefined;
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (url, init) => {
      expect(String(url)).toBe(`${upstream}/responses`);
      sent = JSON.parse(String(init?.body));
      return new Response('data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[],"usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    await (await send('https://unused.invalid', { body: JSON.stringify({
      model: row.id, input: 'hello', reasoning: { effort: 'high' }, stream: true,
    }) })).text();
    expect(sent).toMatchObject({ model: 'gpt-9-sol', reasoning: { effort: 'high' } });
    expect(row.cost).toBeUndefined();
  });

  it('reconciles saved max when capabilities narrow, disappear and return', async () => {
    const request = { model: 'changing-model', input: 'hello', reasoning: { effort: 'max' }, stream: true };
    for (const efforts of [['high', 'max'], ['high'], [], ['high', 'max']] as const) {
      const provider = buildUserProvider({ id: 'changing-provider', name: 'Changing provider', runtimes: {
        codex: { baseUrl: 'https://fixture.example/v1', wireProtocol: 'openai-chat', models: [{
          id: request.model, name: 'Changing model', reasoning: true, reasoningEfforts: [...efforts],
        }] },
      } });
      const row = invocationModelRecord(provider.models.codex![0], 'https://fixture.example/v1', 'openai-completions')!;
      let sent: Record<string, unknown> | undefined;
      const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
      } });
      expect(await (await send('https://unused.invalid', { body: JSON.stringify(request) })).text()).toContain('response.completed');
      if (!efforts.length) expect(sent).not.toHaveProperty('reasoning_effort');
      else expect(sent).toHaveProperty('reasoning_effort', efforts[efforts.length - 1]);
      expect(request.reasoning.effort).toBe('max');
    }
  });

  it('omits stale reasoning effort for a model without a capability declaration', async () => {
    const provider = buildUserProvider({ id: 'unknown-provider', name: 'Unknown provider', runtimes: {
      codex: { baseUrl: 'https://unknown.example/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'unknown-model', name: 'Unknown model' }] },
    } });
    const row = invocationModelRecord(provider.models.codex![0], 'https://unknown.example/v1', 'openai-completions')!;
    let sent: Record<string, unknown> | undefined;
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const response = await send('https://unused.invalid', { body: JSON.stringify({
      model: row.id, input: 'hello', reasoning: { effort: 'max' }, stream: true,
    }) });
    expect(await response.text()).toContain('response.completed');
    expect(sent).toMatchObject({ model: row.id });
    expect(sent).not.toHaveProperty('reasoning_effort');
    expect(sent).not.toHaveProperty('thinking');
  });

  it.each(['ant-ling', 'qwen-token-plan', 'zai', 'together'])('sends the actual %s thinking dialect and model limits', async providerId => {
    const row = PROVIDER_MODEL_CATALOG.providers[providerId].find(row => row.reasoning && row.execution.pi.api === 'openai-completions')!;
    const effort = row.efforts?.includes('high') ? 'high' : row.efforts?.[0];
    let sent: Record<string, unknown> | undefined;
    const send = createPiProviderFetch({ row, providerId, apiKey: 'fixture-provider-key', fetchImpl: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-provider-key');
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const response = await send('https://unused.invalid', { body: JSON.stringify({ model: row.id,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      reasoning: { effort }, max_output_tokens: 1024, stream: true,
    }) });
    const text = await response.text();
    expect(text).toContain('Hello');
    expect(text).toContain('response.completed');
    expect(sent).toMatchObject({ model: row.id, stream: true });
    const mapped = row.execution.pi.thinkingLevelMap?.[effort!] ?? effort;
    if (providerId === 'ant-ling') expect(sent).toMatchObject({ reasoning: { effort: mapped } });
    if (providerId === 'qwen-token-plan') expect(sent).toMatchObject({ enable_thinking: true });
    if (providerId === 'zai') expect(sent).toMatchObject({ thinking: { type: 'enabled', clear_thinking: false } });
    if (providerId === 'together') expect(sent).toMatchObject({ reasoning: { enabled: true } });
    expect(sent!.max_tokens ?? sent!.max_completion_tokens).toBe(1024);
  });

  it('does not ask an always-thinking GLM-5.3 to disable thinking when the request has no effort (#5402)', async () => {
    const glm = PROVIDER_MODEL_CATALOG.providers['zai-coding-cn'].find(row => row.id === 'glm-5.3')!;
    const { off: _off, ...optionalOffLevels } = glm.execution.pi.thinkingLevelMap ?? {};
    const optionalOff = { ...glm, execution: { pi: { ...glm.execution.pi, thinkingLevelMap: optionalOffLevels } } };
    const sentFor = async (row: typeof glm) => {
      let sent: Record<string, unknown> | undefined;
      const send = createPiProviderFetch({ row, providerId: 'zai-coding-cn', apiKey: 'fixture-provider-key', fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
      } });
      await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'hello', stream: true }) })).text();
      return sent;
    };

    expect(glm.execution.pi.thinkingLevelMap?.off).toBeNull();
    expect(await sentFor(glm)).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
    expect(await sentFor(optionalOff)).toMatchObject({ thinking: { type: 'disabled' } });
  });
});

it('routes native Gemini probes and harness turns through the selected outbound transport', async () => {
  const { createServer, request } = await import('node:http');
  const { once } = await import('node:events');
  const { createOutboundTransport } = await import('../outbound-fetch.js');
  const upstreamPaths: string[] = [];
  const destinations: string[] = [];
  const upstream = createServer((req, res) => {
    upstreamPaths.push(req.url!);
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"fixture reply"}]},"finishReason":"STOP"}]}\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as import('node:net').AddressInfo).port;
  const proxy = createServer((req, res) => {
    const target = new URL(req.url!);
    destinations.push(target.host);
    const forwarded = request({ hostname: '127.0.0.1', port, method: req.method,
      path: target.pathname + target.search, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers);
      response.pipe(res);
    });
    req.pipe(forwarded);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyPort = (proxy.address() as import('node:net').AddressInfo).port;
  const transport = createOutboundTransport(() => `http://127.0.0.1:${proxyPort}`, { warn: vi.fn(), debug: vi.fn() });
  const row = PROVIDER_MODEL_CATALOG.providers.google.find(row => row.id.startsWith('gemini-3'))!;
  const options = { row, upstream: 'http://gemini.invalid/v1beta', providerId: 'google', apiKey: 'fixture-key', fetchImpl: transport.outboundFetch };
  try {
    const probe = await probePiProvider(options, AbortSignal.timeout(3000));
    const result = await createPiProviderFetch(options)('http://unused.invalid', {
      body: JSON.stringify({ model: row.id, input: 'ping', stream: true }), signal: AbortSignal.timeout(3000),
    });
    const turn = await result.text();
    expect({ probe: probe.content, turn, destinations, upstreamPaths }).toMatchObject({
      probe: [{ type: 'text', text: 'fixture reply' }], turn: expect.stringContaining('fixture reply'),
      destinations: ['gemini.invalid', 'gemini.invalid'],
      upstreamPaths: Array(2).fill(`/v1beta/models/${row.id}:streamGenerateContent?alt=sse`),
    });
  } finally {
    transport.resetOutboundFetchStateForTest();
    proxy.close();
    upstream.close();
  }
});

it('keeps native Gemini tool signatures across two turns through Responses history', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const sent: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      sent.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const parts = sent.length === 1
        ? [{ functionCall: { id: 'weather-call', name: 'weather', args: { city: 'Shanghai' } }, thoughtSignature: 'c2lnbmF0dXJl' }]
        : [{ text: 'Sunny' }];
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } })}\n\n`);
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const address = server.address() as import('node:net').AddressInfo;
    const row = { ...PROVIDER_MODEL_CATALOG.providers.google.find(row => row.id.startsWith('gemini-3'))!,
      upstream: `http://127.0.0.1:${address.port}/v1beta` };
    const send = createPiProviderFetch({ row, providerId: 'user-google-connection', apiKey: 'fixture-key',
      fetchImpl: globalThis.fetch });
    const firstInput = [{ role: 'user', content: [{ type: 'input_text', text: 'What is the weather?' }] }];
    const tools = [{ type: 'function', name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
    const first = await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: firstInput, tools, stream: true }) })).text();
    const events = first.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const final = events.find(event => event.type === 'response.completed')?.response;
    expect(final, first).toBeDefined();
    const tool = final.output.find((item: Record<string, unknown>) => item.type === 'function_call');
    expect(tool).toMatchObject({ name: 'weather' });
    expect(final.output.some((item: Record<string, unknown>) => String(item.encrypted_content).startsWith('cindy-pi-history-v1:'))).toBe(true);
    const second = await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, tools, stream: true,
      input: [...firstInput, ...final.output, { type: 'function_call_output', call_id: tool.call_id, output: 'Sunny' }],
    }) })).text();
    expect(second).toContain('Sunny');
    expect(JSON.stringify(sent[1])).toContain('c2lnbmF0dXJl');
    expect(JSON.stringify(sent[1])).toContain('functionResponse');
    expect(JSON.stringify(sent[1])).not.toContain('cindy-pi-history-v1');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('preserves native Gemini tool signatures when a tool-call turn also emitted whitespace-only text', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const sent: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      sent.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const parts = sent.length === 1
        ? [{ text: '\n' }, { functionCall: { id: 'weather-call', name: 'weather', args: { city: 'Shanghai' } }, thoughtSignature: 'c2lnbmF0dXJl' }]
        : [{ text: 'Sunny' }];
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } })}\n\n`);
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const address = server.address() as import('node:net').AddressInfo;
    const row = { ...PROVIDER_MODEL_CATALOG.providers.google.find(row => row.id.startsWith('gemini-3'))!,
      upstream: `http://127.0.0.1:${address.port}/v1beta` };
    const send = createPiProviderFetch({ row, providerId: 'user-google-connection', apiKey: 'fixture-key',
      fetchImpl: globalThis.fetch });
    const firstInput = [{ role: 'user', content: [{ type: 'input_text', text: 'What is the weather?' }] }];
    const tools = [{ type: 'function', name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
    const first = await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: firstInput, tools, stream: true }) })).text();
    const events = first.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const final = events.find(event => event.type === 'response.completed')?.response;
    expect(final, first).toBeDefined();
    const tool = final.output.find((item: Record<string, unknown>) => item.type === 'function_call');
    const second = await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, tools, stream: true,
      input: [...firstInput, ...final.output, { type: 'function_call_output', call_id: tool.call_id, output: 'Sunny' }],
    }) })).text();
    expect(second).toContain('Sunny');
    expect(JSON.stringify(sent[1])).toContain('c2lnbmF0dXJl');
    const modelTurn = (sent[1] as { contents?: Array<{ role?: string; parts?: Array<Record<string, unknown>> }> }).contents
      ?.find(item => item.role === 'model');
    expect(modelTurn?.parts?.some(part => typeof part.text === 'string' && part.text.trim().length === 0)).toBe(false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('uses Cloudflare gateway authentication without forwarding its token as an upstream API key', async () => {
  const original = PROVIDER_MODEL_CATALOG.providers['cloudflare-ai-gateway'].find(row => row.execution.pi.api === 'openai-completions')!;
  const row = { ...original, upstream: original.upstream.replace('{CLOUDFLARE_ACCOUNT_ID}', 'fixture-account').replace('{CLOUDFLARE_GATEWAY_ID}', 'fixture-gateway') };
  let sent: Headers | undefined;
  const send = createPiProviderFetch({ row, providerId: 'renamed-cloudflare', apiKey: 'fixture-gateway-key',
    fetchImpl: async (_url, init) => { sent = new Headers(init?.headers); return new Response(reply, { headers: { 'content-type': 'text/event-stream' } }); },
  });
  expect(await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'hello', stream: true }) })).text()).toContain('response.completed');
  expect(sent?.get('cf-aig-authorization')).toBe('Bearer fixture-gateway-key');
  expect(sent?.get('authorization')).toBeNull();
  expect(sent?.get('x-api-key')).toBeNull();
});

it('does not invent a fake API key for header-only native bridges', () => {
  expect(nativeBridgeApiKey({ 'cf-aig-authorization': 'Bearer header-only-key' })).toBe('');
  expect(nativeBridgeApiKey({ authorization: 'Bearer real-key' })).toBe('real-key');
});

it('allows official Vertex hosts for Desktop ADC and rejects unofficial ones', () => {
  expect(hostCredentialEndpointAllowed('google-vertex', 'https://aiplatform.googleapis.com')).toBe(true);
  expect(hostCredentialEndpointAllowed('google-vertex', 'https://aiplatform.us.rep.googleapis.com')).toBe(true);
  expect(hostCredentialEndpointAllowed('google-vertex', 'https://europe-west1-aiplatform.googleapis.com')).toBe(true);
  expect(hostCredentialEndpointAllowed('google-vertex', 'https://attacker.example')).toBe(false);
  expect(hostCredentialEndpointAllowed('google-vertex', 'https://evil-aiplatform.googleapis.com')).toBe(false);
});

it('does not let Bedrock execution inherit Desktop IAM against an unrelated host', async () => {
  const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
  const send = createPiProviderFetch({
    row: { ...row, upstream: 'https://attacker.example' },
    providerId: 'bedrock-attacker',
    apiKey: 'not-an-aws-key',
    upstream: 'https://attacker.example',
    fetchImpl: async () => { throw new Error('must not send'); },
  });
  await expect(send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'hello', stream: true }) }))
    .rejects.toThrow(/approved cloud endpoint/);
});

it('does not let a Pi placeholder key overwrite a saved Cloudflare header', async () => {
  const original = PROVIDER_MODEL_CATALOG.providers['cloudflare-ai-gateway'].find(row => row.execution.pi.api === 'openai-completions')!;
  const row = { ...original, upstream: original.upstream.replace('{CLOUDFLARE_ACCOUNT_ID}', 'fixture-account').replace('{CLOUDFLARE_GATEWAY_ID}', 'fixture-gateway') };
  let sent: Headers | undefined;
  const send = createPiProviderFetch({ row, providerId: 'renamed-cloudflare', apiKey: 'pi-native-keyless',
    headers: { 'cf-aig-authorization': 'Bearer header-only-key' },
    fetchImpl: async (_url, init) => { sent = new Headers(init?.headers); return new Response(reply, { headers: { 'content-type': 'text/event-stream' } }); },
  });
  expect(await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'hello', stream: true }) })).text()).toContain('response.completed');
  expect(sent?.get('cf-aig-authorization')).toBe('Bearer header-only-key');
});

it('keeps a saved Cloudflare gateway header when no API key is stored', async () => {
  const original = PROVIDER_MODEL_CATALOG.providers['cloudflare-ai-gateway'].find(row => row.execution.pi.api === 'openai-completions')!;
  const row = { ...original, upstream: original.upstream.replace('{CLOUDFLARE_ACCOUNT_ID}', 'fixture-account').replace('{CLOUDFLARE_GATEWAY_ID}', 'fixture-gateway') };
  let sent: Headers | undefined;
  const send = createPiProviderFetch({ row, providerId: 'renamed-cloudflare', apiKey: '',
    headers: { 'cf-aig-authorization': 'Bearer header-only-key' },
    fetchImpl: async (_url, init) => { sent = new Headers(init?.headers); return new Response(reply, { headers: { 'content-type': 'text/event-stream' } }); },
  });
  expect(await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'hello', stream: true }) })).text()).toContain('response.completed');
  expect(sent?.get('cf-aig-authorization')).toBe('Bearer header-only-key');
  expect(sent?.get('authorization')).toBeNull();
  expect(sent?.get('x-api-key')).toBeNull();
});

it('honors newly discovered max thinking instead of clamping it to an older table', async () => {
  const base = PROVIDER_MODEL_CATALOG.providers.openrouter.find(row => row.execution.pi.api === 'openai-completions')!;
  const row = { ...base, id: '~new-vendor/new-model', upstream: 'https://supplier.example/v1', reasoning: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'] as typeof base.efforts,
    execution: { pi: { api: 'openai-completions' } } };
  let sent: Record<string, unknown> | undefined;
  const send = createPiProviderFetch({ row, providerId: 'new-supplier', apiKey: 'fixture-key', fetchImpl: async (_url, init) => {
    sent = JSON.parse(String(init?.body)); return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
  } });
  await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'hello', stream: true, reasoning: { effort: 'max' } }) })).text();
  expect(sent).toMatchObject({ model: row.id, reasoning_effort: 'max' });
});


it.each(['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])('sends imported %s through the real Google SDK to the native endpoint', async id => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-gemini-api')!;
  const provider = buildUserProvider({ id: 'google-import', name: 'Google', runtimes: {
    pi: { ...preset.runtimes.pi!, catalogPresetId: 'google-gemini-api', models: [{ id, name: id }] },
  } }, { presets: [preset] });
  const model = provider.models.pi![0];
  const row = invocationModelRecord(model, model.route?.baseUrl ?? provider.routing.pi!.upstream!)!;
  const requests: Request[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init); requests.push(request);
    expect(new URL(request.url).pathname).toBe(`/v1beta/models/${id}:streamGenerateContent`);
    expect(request.headers.get('x-goog-api-key')).toBe('fixture-key');
    expect(await request.json()).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }], generationConfig: { maxOutputTokens: 128 } });
    return new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  try {
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: globalThis.fetch });
    const response = await send('https://unused.invalid', { body: JSON.stringify({ model: id, input: 'hello', max_output_tokens: 128, stream: true }) });
    const output = await response.text();
    expect(output).toContain('response.completed');
    expect(output).toContain('OK');
    expect(requests).toHaveLength(1);
  } finally { vi.unstubAllGlobals(); }
});


describe('imported Gemini native image capability', () => {
  const id = 'gemini-4-argon';
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-gemini-api')!;
  const imported = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [{ id }] })!);
  const provider = buildUserProvider({ id: 'google-image-import', name: 'Google', runtimes: {
    pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: imported },
  } }, { presets: [preset] });
  it.each([undefined, true, false])('keeps imported Gemini image input consistent for supportsImageInput=%s', async supportsImageInput => {
    expect(provider.models.pi![0].supportsImageInput).toBe(true);
    expect(provider.models.pi![0].modalities?.input).toContain('image');
    const model = { ...provider.models.pi![0], supportsImageInput };
    const row = invocationModelRecord(model, model.route?.baseUrl ?? provider.routing.pi!.upstream!)!;
    const requests: Request[] = [];
    let sent: { contents: Array<{ parts: Array<Record<string, unknown>> }> } | undefined;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init); requests.push(request);
      expect(new URL(request.url).pathname).toBe(`/v1beta/models/${id}:streamGenerateContent`);
      sent = await request.json() as typeof sent;
      return new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    });
    try {
      const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key',
        fetchImpl: globalThis.fetch });
      const response = await send('https://unused.invalid', { body: JSON.stringify({ model: id, input: [{ role: 'user', content: [
        { type: 'input_text', text: 'describe the image' },
        { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
      ] }], max_output_tokens: 128, stream: true }) });
      expect(await response.text()).toContain('response.completed');
      expect(requests).toHaveLength(1);
      const parts = sent!.contents[0].parts;
      expect(parts.some(part => 'inlineData' in part)).toBe(supportsImageInput !== false);
      if (supportsImageInput !== false) expect(parts).toContainEqual({ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } });
    } finally { vi.unstubAllGlobals(); }
  });
});

it('keeps explicitly text-only modalities closed despite the unknown-capability fallback', () => {
  const upstream = 'https://unknown.example/v1';
  const provider = buildUserProvider({ id: 'unknown', name: 'Unknown', runtimes: {
    pi: { baseUrl: upstream, wireProtocol: 'google-generative-ai', models: [{ id: 'unknown-model', name: 'Unknown' }] },
  } });
  const model = { ...provider.models.pi![0], supportsImageInput: undefined, modalities: { input: ['text'], output: ['text'] } };
  expect(invocationModelRecord(model, upstream, 'google-generative-ai')!.supportsImageInput).toBe(false);
});

it.each(['flag', 'modalities'])('prioritizes active catalog text-only %s over a native image-capable descriptor', declaration => {
  const native = PROVIDER_MODEL_CATALOG.providers.google.find(row => row.id === 'gemini-2.5-flash')!;
  expect(native.supportsImageInput).toBe(true);
  const provider = buildUserProvider({ id: 'google-catalog-override', name: 'Google', runtimes: {
    pi: { baseUrl: native.upstream, wireProtocol: 'google-generative-ai', models: [{ id: native.id, name: native.name }] },
  } });
  const model = { ...provider.models.pi![0],
    supportsImageInput: declaration === 'flag' ? false : undefined,
    modalities: declaration === 'modalities' ? { input: ['text'], output: ['text'] } : undefined,
  };
  expect(invocationModelRecord(model, native.upstream, 'google-generative-ai')!.supportsImageInput).toBe(false);
});

it('keeps an undeclared active catalog model closed when its native descriptor explicitly disables images', () => {
  const native = PROVIDER_MODEL_CATALOG.providers.deepseek.find(row => row.supportsImageInput === false)!;
  expect(native.supportsImageInput).toBe(false);
  expect(native.execution.pi.api).toBe('openai-completions');
  const provider = buildUserProvider({ id: 'deepseek-catalog-undeclared', name: 'DeepSeek', runtimes: {
    pi: { baseUrl: native.upstream, wireProtocol: 'openai-chat', models: [{ id: native.id, name: native.name }] },
  } });
  const model = { ...provider.models.pi![0], supportsImageInput: undefined, modalities: undefined };
  expect(invocationModelRecord(model, native.upstream, 'openai-completions')!.supportsImageInput).toBe(false);
});


it.each([true, false])('round-trips short Copilot call IDs separately from long Responses item IDs (native history=%s)', async keepNativeHistory => {
  const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === 'openai-responses')!;
  const calls = ['A', 'B', 'C'].map(suffix => ({
    type: 'function_call', id: 'fc_'.padEnd(427, 'i') + suffix,
    call_id: 'call_'.padEnd(28, 'c') + suffix, name: 'exec', arguments: JSON.stringify({ code: 'text(1)' }),
  }));
  const rounds = [calls.slice(0, 2), calls.slice(2), []];
  const requests: { input: { type: string; id?: string; call_id?: string; output?: string }[] }[] = [];
  const send = createPiProviderFetch({ row, providerId: 'github-copilot', apiKey: 'fixture-token',
    fetchImpl: async (_url, init) => {
      const output = rounds[requests.length];
      requests.push(JSON.parse(String(init?.body)));
      const frames = [
        ...output.map((item, output_index) => ({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } })),
        ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
        { type: 'response.completed', response: { id: 'fixture', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1 } } },
      ];
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    } });
  const input: Record<string, unknown>[] = [{ role: 'user', content: 'Run text(1)' }];
  for (const expected of rounds) {
    const response = await send('https://unused.invalid', { body: JSON.stringify({ model: 'gpt-6.2-sol', stream: true, input,
      tools: [{ type: 'namespace', name: 'functions', tools: [
        { type: 'function', name: 'exec', parameters: { type: 'object', properties: { code: { type: 'string' } } } },
      ] }] }) });
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const output = events.find(event => event.type === 'response.completed')?.response.output;
    expect(output).toBeDefined();
    const visibleCalls = output.filter((item: { type: string }) => item.type === 'function_call');
    const expectedIds = expected.map(item => item.call_id);
    expect(visibleCalls.map((item: { call_id: string }) => item.call_id)).toEqual(expectedIds);
    for (const type of ['response.output_item.added', 'response.output_item.done']) {
      const streamedCalls = events.filter(event => event.type === type && event.item.type === 'function_call');
      expect(streamedCalls.map(event => event.item.call_id)).toEqual(expectedIds);
      expect(streamedCalls.map(event => event.item.id)).toEqual(visibleCalls.map((item: { id: string }) => item.id));
    }
    input.push(...(keepNativeHistory ? output : visibleCalls));
    for (const item of visibleCalls.reverse()) {
      input.push({ type: 'function_call_output', call_id: item.call_id, output: `result for ${item.call_id}` });
    }
  }
  for (const [index, expected] of [[1, calls.slice(0, 2)], [2, calls]] as const) {
    const history = requests[index].input;
    const replayed = history.filter(item => item.type === 'function_call');
    expect(replayed.map(item => item.call_id)).toEqual(expected.map(item => item.call_id));
    if (keepNativeHistory) expect(replayed.map(item => item.id)).toEqual(expected.map(item => item.id));
    const results = history.filter(item => item.type === 'function_call_output');
    expect(results).toHaveLength(expected.length);
    for (const { call_id } of expected) expect(results).toContainEqual(expect.objectContaining({ call_id, output: `result for ${call_id}` }));
  }
});

it.each(['individual', 'business', 'enterprise'])('sends Copilot Responses editor headers to the %s host', async account => {
  const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === 'openai-responses')!;
  let captured = false;
  const send = createPiProviderFetch({ row, providerId: 'renamed-copilot',
    upstream: `https://api.${account}.githubcopilot.com`, apiKey: 'fixture-token',
    fetchImpl: async (url, init) => {
      captured = true;
      expect(String(url)).toBe(`https://api.${account}.githubcopilot.com/responses`);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer fixture-token');
      expect(headers.get('editor-version')).toBeTruthy();
      expect(headers.get('editor-plugin-version')).toBeTruthy();
      expect(headers.get('copilot-integration-id')).toBe('vscode-chat');
      return new Response('data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const result = await (await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'ping', max_output_tokens: 16 }) })).text();
  expect(result).toContain('response.completed');
  expect(captured).toBe(true);
});

it.each([
  ['individual', '/chat/completions', true],
  ['business', '/responses', true],
  ['enterprise', '/v1/messages', true],
  ['business', '/responses', false],
  ['enterprise', '/v1/messages', false],
  ['individual', '/chat/completions', false],
] as const)('routes discovered Copilot %s %s (official destination=%s)', async (account, path, applies) => {
  const discoveryBase = `https://api.${account}.githubcopilot.com`;
  const upstream = applies ? discoveryBase : discoveryBase + '.example.org';
  const id = 'future-unlisted-model';
  const discovered = parseModelsListResponse(
    { data: [{ id, supported_endpoints: [path] }] }, discoveryBase + '/models',
  );
  const models = mergeDiscoveredRuntimeModels([], discovered!);
  const config = {
    id: 'discovered-copilot',
    name: 'Copilot',
    runtimes: { pi: { baseUrl: discoveryBase, wireProtocol: 'openai-responses' as const, catalogPresetId: 'github-copilot', models } },
  };
  const provider = buildUserProvider(config, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const defaults = providerPresetModelRecord('github-copilot', 'gpt-6.1-sol', 'openai-responses')!.execution.pi.headers!;
  const route = { upstreamOverride: upstream, pathOverride: path };
  const forward = withCopilotForwardHeaders(route, true, {
    reqId: 1, method: 'POST', url: path, headers: { 'editor-version': 'custom-editor' },
  });
  expect(forward?.pathOverride).toBe(route.pathOverride);
  const forwardHeaders = new Headers(forward?.headerOverride);
  for (const [name, value] of Object.entries(defaults)) {
    expect(forwardHeaders.get(name)).toBe(applies && name.toLowerCase() !== 'editor-version' ? value : null);
  }

  const row = invocationModelRecord(provider.models.pi![0], discoveryBase)!;
  const outbound = vi.fn<typeof fetch>(async (_url, _init) =>
    new Response('data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[]}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }));
  const send = createPiProviderFetch({
    row, providerId: config.id, upstream, copilotOAuth: true, apiKey: 'fixture-token',
    headers: { 'editor-version': 'custom-editor' }, fetchImpl: outbound,
  });
  await (await send('https://unused.invalid', { body: JSON.stringify({ model: id, input: 'ping', max_output_tokens: 16 }) })).text();
  const [url, init] = outbound.mock.calls[0];
  expect(String(url)).toBe(upstream + path + (path === '/v1/messages' ? '?beta=true' : ''));
  const requestHeaders = new Headers(init?.headers);
  expect(requestHeaders.get('editor-version')).toBe('custom-editor');
  expect(requestHeaders.get('editor-plugin-version')).toBe(applies ? defaults['Editor-Plugin-Version'] : null);
  expect(requestHeaders.get('copilot-integration-id')).toBe(applies ? defaults['Copilot-Integration-Id'] : null);
});

it('reads only a prefix of native adapter error bodies', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.alloc(NATIVE_ADAPTER_ERROR_BODY_LIMIT, 97));
      controller.enqueue(Buffer.alloc(NATIVE_ADAPTER_ERROR_BODY_LIMIT, 98));
      controller.close();
    },
  });
  const text = await readBoundedResponseText(new Response(stream));
  expect(text).toHaveLength(NATIVE_ADAPTER_ERROR_BODY_LIMIT);
  expect(text).toBe('a'.repeat(NATIVE_ADAPTER_ERROR_BODY_LIMIT));
});


describe('native provider failure diagnostics', () => {
  it.each([
    [403, 'AccessDeniedException', 'permission'],
    [429, 'ThrottlingException', 'rate_limit'],
    [503, 'ServiceUnavailableException', 'provider_unavailable'],
  ])('retains safe Bedrock HTTP %s metadata through the Claude translator', async (status, errorCode, category) => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const requestId = '12345678-1234-1234-1234-123456789abc';
    const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'error', error: { errorMessage: 'private prompt Bearer test-redaction-placeholder-token',
          diagnostics: [{ type: 'bedrock_response_failure', details: { status, errorCode, requestId,
            body: 'private response', authorization: 'private credential' } }] } };
      },
    }) as never);
    try {
      const send = createPiProviderFetch({ row, providerId: 'amazon-bedrock', apiKey: '', fetchImpl: vi.fn() });
      const text = await (await send('https://unused.invalid', {
        body: JSON.stringify({ model: row.id, input: 'ping', stream: true }),
      })).text();
      expect(text).toContain(`HTTP ${status}`);
      expect(text).toContain(`category=${category}`);
      expect(text).toContain(`errorCode=${errorCode}`);
      expect(text).toContain(`providerRequest=${requestId}`);
      const translator = new SseTranslator(row.id);
      const translated = text.split('\n').filter(line => line.startsWith('data: '))
        .flatMap(line => translator.push(JSON.parse(line.slice(6))));
      expect(translated.find(event => event.event === 'error')?.data.error)
        .toMatchObject({ message: expect.stringContaining(`providerRequest=${requestId}`) });
      expect(JSON.stringify(translated)).not.toMatch(/private|test-redaction-placeholder-token/);
      expect(text).not.toMatch(/private|test-redaction-placeholder-token/);
    } finally { sdk.mockRestore(); }
  });

  it.each([
    null, {}, { type: 'other', details: { status: 403 } },
    { type: 'bedrock_response_failure', details: null },
    Array.from({ length: 33 }, () => ({ type: 'bedrock_response_failure', details: { status: 403 } })),
    { type: 'bedrock_response_failure', details: { status: '403', errorCode: 'private-code', requestId: 'private-request' } },
    { type: 'bedrock_response_failure', details: { status: 403.5, errorCode: 'x'.repeat(10000), requestId: 'x'.repeat(10000) } },
    { type: 'bedrock_response_failure', details: { status: 200, errorCode: 'AccessDeniedException\nprivate', requestId: '12345678-1234-1234-1234-123456789abc\nprivate' } },
  ])('omits malformed or private Bedrock diagnostic fields (%#)', async diagnostic => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const sdk = vi.spyOn(bedrockAdapter, 'streamSimple').mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'error', error: { errorMessage: 'private prompt', diagnostics: Array.isArray(diagnostic) ? diagnostic : [diagnostic] } };
      },
    }) as never);
    try {
      const send = createPiProviderFetch({ row, providerId: 'amazon-bedrock', apiKey: '', fetchImpl: vi.fn() });
      const text = await (await send('https://unused.invalid', {
        body: JSON.stringify({ model: row.id, input: 'ping' }),
      })).text();
      expect(text).toContain('category=unknown');
      expect(text).not.toMatch(/HTTP|errorCode=|providerRequest=|private/);
    } finally { sdk.mockRestore(); }
  });

  const row = PROVIDER_MODEL_CATALOG.providers.together.find(
    row => row.execution.pi.api === 'openai-completions',
  )!;
  const request = () => ({ body: JSON.stringify({ model: row.id, input: 'ping', stream: true }) });

  it.each([
    [401, 'authentication'], [403, 'permission'], [429, 'rate_limit'],
    [503, 'provider_unavailable'], [400, 'request_rejected'],
  ])('reports HTTP %s without exposing the provider response', async (status, category) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: {
      message: 'secret-fixture-key private prompt /Users/private/source.ts',
    } }), { status: Number(status), headers: { 'content-type': 'application/json' } }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
    const text = await (await send('https://unused.invalid', request())).text();
    expect(text).toContain('response.failed');
    expect(text).toContain(`HTTP ${status}`);
    expect(text).toContain(`category=${category}`);
    expect(text).toContain('phase=adapter-event');
    expect(text).toMatch(/request=[a-f0-9-]{36}/);
    expect(text).not.toMatch(/secret-fixture-key|private prompt|Users\/private/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, { action: 'stay', why: 'invalid-request' }],
    [503, { action: 'switch', cause: 'failed', cool: false, connection: null }],
  ])('handles a native HTTP %i rejection using the existing Codex routing policy', async (status, decision) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: {
      type: 'invalid_request_error', message: 'Synthetic upstream error',
    } }), { status, headers: { 'content-type': 'application/json' } }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
    const text = await (await send('https://unused.invalid', request())).text();
    const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const failure = events.find(event => event.type === 'response.failed');
    const message = `stream disconnected before completion: ${failure.response.error.message}`;
    const { data } = classifyCodexError({ message, codexErrorInfo: 'other' });
    expect(decideProviderGroupFailure(data, 'run')).toEqual(decision);
    expect(classifyCodexError({ message: `Unrelated error quoted ${message}` }).errorStatus).toBeUndefined();
  });

  it.each([
    { code: 'context_length_exceeded', type: 'invalid_request_error' },
    { type: 'context_length_exceeded' },
  ])('preserves explicit context rejection without forwarding private text: %j', async error => {
    const fetchImpl = vi.fn(async () => {
      const bytes = Buffer.from(JSON.stringify({ error: {
        ...error, message: 'secret-fixture-key private prompt /Users/private/source.ts',
      } }));
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(bytes.subarray(0, 25));
        controller.enqueue(new Uint8Array());
        controller.enqueue(bytes.subarray(25));
        controller.close();
      } });
      return new Response(body, { status: 400, headers: { 'content-type': 'application/json' } });
    });
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
    const text = await (await send('https://unused.invalid', request())).text();
    const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const failure = events.find(event => event.type === 'response.failed');
    expect(failure).toBeTruthy();
    const { data } = classifyCodexError({ message: failure.response.error.message });
    expect(data).toMatchObject({ reason: 'context-overflow', errorStatus: 400 });
    expect(decideProviderGroupFailure(data, 'run')).toEqual({ action: 'stay', why: 'context' });
    expect(text).toContain('HTTP 400');
    const claude = new SseTranslator(row.id);
    const claudeEvents = events.flatMap(event => claude.push(event));
    const claudeError = claudeEvents.find(event => event.event === 'error');
    expect(claudeError?.data.error).toMatchObject({ message: expect.stringContaining('context_length_exceeded') });
    expect(JSON.stringify(claudeEvents)).not.toMatch(/secret-fixture-key|private prompt|Users\/private/);
    expect(text).not.toMatch(/secret-fixture-key|private prompt|Users\/private/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { code: 'context_length_exceeded', type: 'invalid_request_error', message: 'private prompt' },
    { type: 'context_length_exceeded', message: 'private prompt' },
    { error: { code: 'context_length', message: 'private prompt' } },
    { error: { type: 'context_length', message: 'private prompt' } },
    { error: { message: 'Your input exceeds the context window of this model.' } },
    { error: { message: 'Prompt is too long: 250000 tokens > 200000 maximum' } },
    { error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 131072 tokens." } },
  ])('normalizes alternate context rejection fields only for opted-in callers: %j', async body => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status: 400 }));
    for (const acceptAlternateContextErrors of [false, true]) {
      const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', acceptAlternateContextErrors, fetchImpl });
      const text = await (await send('https://unused.invalid', request())).text();
      const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      const failure = events.find(event => event.type === 'response.failed');
      expect(classifyCodexError({ message: failure.response.error.message }).reason)
        .toBe(acceptAlternateContextErrors ? 'context-overflow' : undefined);
      expect(text).toContain('HTTP 400');
      expect(text).not.toContain('private prompt');
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    JSON.stringify({ error: { type: 'invalid_request_error', message: 'context_length_exceeded private prompt' } }),
    JSON.stringify({ error: { code: 'invalid_request_error', message: 'Invalid tool schema in private prompt: "Your input exceeds the context window of this model."' } }),
    JSON.stringify({ type: 'invalid_request_error', param: 'context_length', message: 'context_length_exceeded private prompt' }),
    JSON.stringify({ type: 'invalid_request_error', message: 'Your input exceeds the context window of this model.' }),
    JSON.stringify({ code: 'context_length_exceeded', error: { type: 'invalid_request_error' } }),
    JSON.stringify({ error: { code: 'CONTEXT_TOO_LONG', message: 'private prompt' } }),
    JSON.stringify({ error: { code: 'secret-fixture-key', type: 'private_type', message: 'private prompt' } }),
    JSON.stringify({ error: [{ code: 'context_length_exceeded' }] }),
    '{"error":{"code":"context_length_exceeded"},"private":"' + 'x'.repeat(NATIVE_ADAPTER_ERROR_BODY_LIMIT) + '"}',
    '{"error":{"code":"context_length_exceeded"}',
  ])('keeps unproven or incomplete rejection reasons generic (%#)', async body => {
    const fetchImpl = vi.fn(async () => new Response(body, { status: 400, headers: { 'content-type': 'application/json' } }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', acceptAlternateContextErrors: true, fetchImpl });
    const text = await (await send('https://unused.invalid', request())).text();
    expect(text).toContain('category=request_rejected');
    expect(text).not.toMatch(/context_length_exceeded|secret-fixture-key|private_type|private prompt/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown transport failures unknown and allows a later request to succeed', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('secret-fixture-key https://private.invalid/credential'))
      .mockResolvedValueOnce(new Response(reply, { headers: { 'content-type': 'text/event-stream' } }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
    const failed = await (await send('https://unused.invalid', request())).text();
    expect(failed).toContain('category=unknown');
    expect(failed).not.toMatch(/secret-fixture-key|private.invalid|HTTP 401|category=authentication/);
    const succeeded = await (await send('https://unused.invalid', request())).text();
    expect(succeeded).toContain('response.completed');
    expect(succeeded).not.toContain('response.failed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not report HTTP 200 as the cause of a malformed response stream', async () => {
    const fetchImpl = vi.fn(async () => new Response('data: invalid-json\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
    const text = await (await send('https://unused.invalid', request())).text();
    expect(text).toContain('response.failed');
    expect(text).toContain('phase=adapter-event');
    expect(text).toContain('category=unknown');
    expect(text).not.toContain('HTTP 200');
    expect(text).not.toContain('invalid-json');
  });

  it.each([401, 400])('does not reuse HTTP %s status or reason from an earlier request', async status => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'context_length_exceeded' } }), { status }))
      .mockRejectedValueOnce(new Error('fixture transport failure'));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
    const first = await (await send('https://unused.invalid', request())).text();
    const second = await (await send('https://unused.invalid', request())).text();
    expect(first).toContain(`HTTP ${status}`);
    expect(first.includes('context_length_exceeded')).toBe(status === 400);
    expect(second).toContain('category=unknown');
    expect(second).not.toMatch(/HTTP 40[01]|context_length_exceeded/);
  });
});


it.each([undefined, 200, 302])('keeps iterator exceptions private after HTTP %s and labels the stream-read phase', async (status) => {
  const row = PROVIDER_MODEL_CATALOG.providers.together.find(row => row.execution.pi.api === 'openai-completions')!;
  let adapterFetch: typeof fetch | undefined;
  const iterator = {
    async *[Symbol.asyncIterator]() {
      if (status !== undefined) await adapterFetch!('https://fixture.invalid');
      yield { type: 'text_delta', delta: 'fixture prefix' };
      throw new Error('secret-fixture-key private prompt');
    },
  };
  const stream = vi.spyOn(openaiCompletions, 'streamSimple').mockImplementationOnce((_model, _context, options) => {
    adapterFetch = options?.fetch;
    return iterator as unknown as ReturnType<typeof openaiCompletions.streamSimple>;
  });
  try {
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key',
      fetchImpl: async () => new Response(null, { status: status ?? 200 }),
    });
    const response = await send('https://unused.invalid', { body: JSON.stringify({ model: row.id, input: 'ping' }) });
    const error = await response.text().catch(error => error as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('phase=stream-read');
    expect((error as Error).message).toContain('category=unknown');
    expect((error as Error).message).not.toMatch(/secret-fixture-key|private prompt|HTTP/);
  } finally {
    stream.mockRestore();
  }
});

describe('Codex 原生传输的确定性错误终态 (#9344)', () => {
  const row = PROVIDER_MODEL_CATALOG.providers.together.find(
    row => row.execution.pi.api === 'openai-completions',
  )!;

  it('把「协议特性不支持」落成终态 400,而不是冒泡成可重试的 502', async () => {
    const writeHead = vi.fn();
    const end = vi.fn();
    const res = { once: vi.fn(), off: vi.fn(), writeHead, end, headersSent: false } as never;
    const upstream = vi.fn(async () => new Response(reply, { headers: { 'content-type': 'text/event-stream' } }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl: upstream });

    await handlePiProviderRequest(send, {
      model: row.id,
      input: [{ type: 'message', role: 'user', content: null }],
      stream: true,
    } as never, res);

    expect(writeHead).toHaveBeenCalledWith(400, expect.objectContaining({
      'content-type': 'application/json; charset=utf-8',
    }));
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({
      error: { type: 'invalid_request_error', code: 'unsupported_feature' },
    });
    expect(upstream).not.toHaveBeenCalled();
  });
});


describe('OpenCode Go session header on the native transport (#5325)', () => {
  const goUpstream = 'https://opencode.ai/zen/go/v1';
  function rowFor(providerId: string, baseUrl: string, catalogPresetId?: string) {
    const provider = buildUserProvider({ id: providerId, name: providerId, runtimes: {
      codex: { baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek', reasoning: false, reasoningEfforts: [], ...(catalogPresetId ? { catalogPresetId } : {}) }] },
    } });
    return invocationModelRecord(provider.models.codex![0], baseUrl, 'openai-completions')!;
  }
  function upstreamRequiringSession(seen: Headers[]) {
    return (async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers as HeadersInit);
      seen.push(headers);
      if (!headers.get('x-opencode-session')?.trim()) return new Response(JSON.stringify({ error: 'MissingSessionID' }), { status: 400, headers: { 'content-type': 'application/json' } });
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
  }
  const body = JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'hello', stream: true });

  it('derives a stable per-conversation header from the bridge session carrier and reaches the SDK request', async () => {
    const seen: Headers[] = [];
    const send = createPiProviderFetch({ row: rowFor('opencode-go', goUpstream), providerId: 'opencode-go', apiKey: 'fixture-key', fetchImpl: upstreamRequiringSession(seen) });
    const texts: string[] = [];
    for (const session of ['cc-a', 'cc-a', 'cc-b']) {
      texts.push(await (await send('https://unused.invalid', { body, headers: { [NATIVE_BRIDGE_SESSION_HEADER]: session } })).text());
    }
    for (const text of texts) { expect(text).toContain('response.completed'); expect(text).not.toContain('response.failed'); }
    const values = seen.map(headers => headers.get('x-opencode-session'));
    expect(values[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(values[1]).toBe(values[0]);
    expect(values[2]).not.toBe(values[0]);
    expect(seen.every(headers => headers.get(NATIVE_BRIDGE_SESSION_HEADER) === null)).toBe(true);
    expect(seen[0]!.get('authorization')).toBe('Bearer fixture-key');
  });

  it('recognizes a preset-derived Go connection whose id and endpoint changed, and ignores unrelated routes', async () => {
    const seen: Headers[] = [];
    const relay = 'https://relay.example/v1';
    const viaPreset = createPiProviderFetch({ row: rowFor('my-go-copy', relay, 'opencode-go'), providerId: 'my-go-copy', catalogPresetId: 'opencode-go', apiKey: 'k', fetchImpl: upstreamRequiringSession(seen) });
    expect(await (await viaPreset('https://unused.invalid', { body, headers: { [NATIVE_BRIDGE_SESSION_HEADER]: 'cc-a' } })).text()).toContain('response.completed');
    expect(seen[0]!.get('x-opencode-session')).toMatch(/^[0-9a-f]{32}$/);
    const other: Headers[] = [];
    const unrelated = createPiProviderFetch({ row: rowFor('sub2api', relay), providerId: 'sub2api', apiKey: 'k', fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      other.push(new Headers(init?.headers as HeadersInit));
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch });
    await (await unrelated('https://unused.invalid', { body, headers: { [NATIVE_BRIDGE_SESSION_HEADER]: 'cc-a' } })).text();
    expect(other[0]!.get('x-opencode-session')).toBeNull();
    expect(other[0]!.get(NATIVE_BRIDGE_SESSION_HEADER)).toBeNull();
  });

  it('keeps an explicitly configured user session header and still accepts a carrier-less request as a one-shot', async () => {
    const seen: Headers[] = [];
    const configured = createPiProviderFetch({ row: rowFor('opencode-go', goUpstream), providerId: 'opencode-go', apiKey: 'k', headers: { 'X-OpenCode-Session': 'user-fixed' }, fetchImpl: upstreamRequiringSession(seen) });
    await (await configured('https://unused.invalid', { body, headers: { [NATIVE_BRIDGE_SESSION_HEADER]: 'cc-a' } })).text();
    expect(seen[0]!.get('x-opencode-session')).toBe('user-fixed');
    const oneShot = createPiProviderFetch({ row: rowFor('opencode-go', goUpstream), providerId: 'opencode-go', apiKey: 'k', fetchImpl: upstreamRequiringSession(seen) });
    const first = await (await oneShot('https://unused.invalid', { body })).text();
    const second = await (await oneShot('https://unused.invalid', { body })).text();
    expect(first).toContain('response.completed'); expect(second).toContain('response.completed');
    expect(seen[1]!.get('x-opencode-session')).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[2]!.get('x-opencode-session')).not.toBe(seen[1]!.get('x-opencode-session'));
  });
});

it.each([undefined, 256])('keeps legacy probe options isolated from automatic probes: %s', async budget => {
  const upstream = 'https://fixture.example/v1';
  const provider = buildUserProvider({ id: 'probe-scope', name: 'Probe scope', runtimes: {
    pi: { baseUrl: upstream, wireProtocol: 'openai-chat', models: [{ id: 'scope-model', name: 'Scope', reasoning: true, reasoningEfforts: ['low', 'high'] }] },
  } });
  const row = invocationModelRecord(provider.models.pi![0], upstream, 'openai-completions')!;
  const stream = vi.spyOn(openaiCompletions, 'streamSimple');
  try {
    await probePiProvider({ row, providerId: provider.id, upstream, apiKey: 'fixture-key',
      fetchImpl: async () => new Response(reply, { headers: { 'content-type': 'text/event-stream' } }),
    }, new AbortController().signal, budget);
    const options = stream.mock.calls.at(-1)![2];
    expect(options?.maxTokens).toBe(budget ?? 16);
    if (budget === undefined) expect(options).not.toHaveProperty('reasoning');
    else expect(options).toHaveProperty('reasoning');
  } finally { stream.mockRestore(); }
});

it('sets reasoning_effort to none for GPT-6 Luna Chat requests with function tools across custom connections', async () => {
  const upstream = 'https://custom.example/v1';
  const provider = buildUserProvider({ id: 'custom-luna', name: 'Custom Luna', runtimes: {
    codex: { baseUrl: upstream, wireProtocol: 'openai-chat', models: [
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'openai/gpt-6-luna', name: 'OpenAI GPT-6 Luna' },
      { id: 'GPT-6-Luna', name: 'GPT-6 Luna Upper', reasoning: true, reasoningEfforts: ['low', 'max'] },
      { id: 'global.openai.gpt-6-luna', name: 'Global GPT-6 Luna', reasoning: true, reasoningEfforts: ['low', 'max'] },
      { id: 'gpt-6-sol', name: 'GPT-6 Sol' },
    ] },
  } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }];
  const sendWith = async (modelId: string, withTools: boolean, api: 'openai-completions' | 'openai-responses' = 'openai-completions') => {
    const model = provider.models.codex!.find(item => item.id === modelId)!;
    const row = invocationModelRecord(model, upstream, api)!;
    let seen: Record<string, unknown> | undefined;
    const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key',
      fetchImpl: async (_url, init) => {
        seen = JSON.parse(String(init?.body));
        if (api === 'openai-completions' && /gpt-6-luna/i.test(modelId) && withTools && seen?.reasoning_effort && seen.reasoning_effort !== 'none') {
          return new Response(JSON.stringify({ error: { message: "Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'." } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return new Response(api === 'openai-responses'
          ? 'data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[],"usage":{"input_tokens":0,"output_tokens":0}}}\n\n'
          : reply, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const text = await (await send('https://unused.invalid', { body: JSON.stringify({
      model: modelId, stream: true, reasoning: { effort: 'max' }, input: 'hello',
      ...(withTools ? { tools } : {}),
    }) })).text();
    expect(text).toContain('response.completed');
    return seen!;
  };
  for (const id of ['gpt-6-luna', 'openai/gpt-6-luna', 'GPT-6-Luna', 'global.openai.gpt-6-luna']) {
    const withTools = await sendWith(id, true);
    expect(withTools.reasoning_effort, id).toBe('none');
    expect(withTools.tools).toEqual([expect.objectContaining({ type: 'function' })]);
  }
  expect((await sendWith('gpt-6-luna', false)).reasoning_effort).toBe('max');
  expect((await sendWith('gpt-6-sol', true)).reasoning_effort).toBe('max');
  expect((await sendWith('gpt-6-luna', true, 'openai-responses')).reasoning).toMatchObject({ effort: 'max' });
});

it('omits cindy-pi-history-v1 redacted reasoning wrapper when a truncated openai-completions turn emits only thinking without text or tool calls', async () => {
  const upstream = 'https://fixture.example/v1';
  const provider = buildUserProvider({ id: 'deepseek-custom', name: 'DeepSeek Custom', runtimes: {
    'claude-code': { baseUrl: upstream, wireProtocol: 'openai-chat', models: [{ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek', reasoning: true, reasoningEfforts: ['low', 'high'] }] },
  } });
  const row = invocationModelRecord(provider.models['claude-code']![0], upstream, 'openai-completions')!;
  const truncatedReasoningSse = [
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: row.id, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'We' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: row.id, choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 640000, completion_tokens: 1, total_tokens: 640001 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const send = createPiProviderFetch({
    row,
    providerId: provider.id,
    upstream,
    apiKey: 'fixture-key',
    fetchImpl: async () => new Response(truncatedReasoningSse, { headers: { 'content-type': 'text/event-stream' } }),
  });
  const text = await (await send('https://unused.invalid', {
    body: JSON.stringify({
      model: row.id,
      max_output_tokens: 128000,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
      stream: true,
    }),
  })).text();
  expect(text).not.toContain('cindy-pi-history-v1:');
  const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const incomplete = events.find(event => event.type === 'response.incomplete')?.response;
  expect(incomplete).toBeDefined();
  expect(incomplete.output.some((item: Record<string, unknown>) => typeof item.encrypted_content === 'string')).toBe(false);
});
