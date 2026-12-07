import { describe, expect, it, vi } from 'vitest';
import { classifyCodexError } from '../../../../../../packages/maker-core/src/agents/codex/translator.js';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { SseTranslator } from '@cindy/anthropic-responses-bridge';
import { PROVIDER_MODEL_CATALOG, BUNDLED_CATALOG, buildUserProvider, modelProtocolComparison, parseModelsListResponse, mergeDiscoveredRuntimeModels, providerPresetModelRecord } from '@cindy/model-providers';
import { probePiProvider, createPiProviderFetch, handlePiProviderRequest, hostCredentialEndpointAllowed, invocationModelRecord, nativeBridgeApiKey, NATIVE_ADAPTER_ERROR_BODY_LIMIT, NATIVE_BRIDGE_SESSION_HEADER, readBoundedResponseText, sanitizePiAssistantContent, splitPiResponsesToolCallId } from '../pi-provider-transport.js';
import { buildRouteDecision } from '../provider-route.js';
import { withCopilotForwardHeaders } from '../copilot-account-url.js';

vi.mock('@earendil-works/pi-ai/api/openai-completions', async (importOriginal) => ({
  ...await importOriginal<typeof import('@earendil-works/pi-ai/api/openai-completions')>(),
}));

const reply = [
  { id: 'fixture-reply', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' } }] },
  { id: 'fixture-reply', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2 } },
].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n';

describe('Pi-owned transport for Cindy harnesses', () => {
  it('drops empty thinking signatures while retaining substantive assistant output', () => {
    expect(sanitizePiAssistantContent([
      { type: 'thinking', thinking: 'stale', thinkingSignature: '' },
      { type: 'text', text: 'keep this' },
    ] as never)).toEqual([{ type: 'text', text: 'keep this' }]);
  });

  // #10269, unit: the ID-only model on a Messages connection must carry its
  // Chat identity through the installed serializer, including a tool result.
  // Descriptor-only tests cannot catch SDK compatibility/header regressions.
  it.each(['claude-code', 'codex', 'pi'] as const)('round-trips Copilot Carbon text and tools for %s', async agent => {
    const upstream = 'https://api.individual.githubcopilot.com';
    const provider = buildUserProvider({ id: 'copilot-carbon', name: 'Copilot', runtimes: {
      [agent]: { baseUrl: upstream, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot',
        models: [{ id: 'gemini-4-carbon', name: 'Carbon' }] },
    } }, { presets: BUNDLED_CATALOG.presets });
    const model = provider.models[agent]![0];
    const row = invocationModelRecord(model, upstream)!;
    const frames = [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'carbon-call',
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
    expect(call).toMatchObject({ type: 'function_call', call_id: 'carbon-call', name: 'lookup', arguments: '{"key":"fixture"}' });
    // Pi tools are non-strict; supportsStrictMode permits the SDK's explicit
    // false rather than forcing strict validation on arbitrary agent tools.
    expect(requests[0].tools[0].function.strict).toBe(false);
    const second = await (await send('https://unused.invalid', { body: JSON.stringify({ ...options,
      input: [...input, call, { type: 'function_call_output', call_id: call.call_id, output: 'fixture result' }],
    }) })).text();
    expect(requests).toHaveLength(2);
    expect(requests[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'carbon-call', content: 'fixture result' }));
    expect(second).toContain('response.completed');
    expect(second).toContain('Hello');
    expect(second).not.toContain('response.failed');
  });

  // Native bridge regression: create_worker is a prefix of create_workers, so
  // ChatSseTranslator defers its item until finish(). A reasoning-history item
  // must not reuse that reserved output_index or Anthropic loses the tool call.
  // Unit: real native adapter -> Responses SSE -> Anthropic SSE, fake fetch only;
  // previous tests checked response.completed without consuming the second bridge.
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

  // #9630 review, unit: a retained preset ID must not reintroduce the same
  // Messages extension through Claude/Codex's native bridge descriptor.
  it('keeps message-scoped effort out of an edited Anthropic preset bridge', () => {
    const row = invocationModelRecord({ id: 'claude-opus-5', name: 'Opus', group: 'custom',
      contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
      catalogPresetId: 'anthropic-api', api: 'anthropic-messages' }, 'https://relay.example')!;
    expect(row.execution.pi.compat).not.toHaveProperty('supportsMidConvoEffort');
    expect(row.execution.pi.compat).toMatchObject({ forceAdaptiveThinking: true });
  });

  // #9101, unit: preset import + installed Chat SDK serialization protects all
  // harnesses from assuming Messages/Responses based on their names. Existing
  // cases use other suppliers/protocols; the minimum input is the Hinoki seed.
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
  // Unit protocol regression: official Pi SDK defaults must not override Cindy
  // or an explicit legacy title at the final fetch boundary.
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
  // PR server#1096 P1: route-label checks missed the SDK appending /v1/messages
  // to a versioned base. Exercise the production default and official serializer.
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

  // Tier 2: exercise official serializers, not just selected API labels. Responses
  // input is converted once and must reach Kimi's matching endpoint and wire ID.
  it.each(['anthropic-messages', 'openai-responses', 'openai-completions'] as const)(
    'serializes Kimi V6 %s through the installed official adapter', async api => {
      const provider = buildUserProvider({ id: 'kimi-v6', name: 'Kimi', runtimes: { codex: {
        baseUrl: 'https://api.kimi.com/coding/v1', catalogPresetId: 'moonshot-kimi-code', wireProtocol: 'openai-chat',
        models: [{ id: 'k3.1-pro', name: 'K3.1', interfaceId: `moonshot-kimi-code-${api}` }],
      } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      const model = provider.models.codex![0];
      const row = invocationModelRecord(model, model.route!.baseUrl)!;
      let sent: Record<string, unknown> | undefined;
      let destination = '';
      const send = createPiProviderFetch({ row, providerId: provider.id, apiKey: 'fixture-key', fetchImpl: async (url, init) => {
        destination = String(url);
        sent = JSON.parse(String(init?.body));
        const events = [
          { type: 'message_start', message: { id: 'msg-fixture', type: 'message', role: 'assistant', model: 'k3.1-pro', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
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
      expect(sent).toMatchObject({ model: 'k3.1-pro' });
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
    // Compare the same imported model with no declaration and explicit on/off values.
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
        // Existing bridge fixture bytes; this checks serialization, not real recognition.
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

// #11326, unit: the bundled-model tests cannot catch missing defaults for a newly
// discovered Responses model. Observe the transparent route and the SDK's fetch input.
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

  // #8974, unit: real Pi SDK -> Responses SSE -> Codex classifier. Existing
  // status-only tests cannot detect lost safe reasons; only exact structured
  // context codes qualify, never arbitrary provider prose or a generic 400.
  it.each([
    { code: 'context_length_exceeded', type: 'invalid_request_error' },
    { type: 'context_length_exceeded' },
  ])('preserves explicit context rejection without forwarding private text: %j', async error => {
    const fetchImpl = vi.fn(async () => {
      const bytes = Buffer.from(JSON.stringify({ error: {
        ...error, message: 'secret-fixture-key private prompt /Users/private/source.ts',
      } }));
      // Network chunks may split the enum; an empty chunk must not affect parsing.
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
    expect(classifyCodexError({ message: failure.response.error.message }).reason).toBe('context-overflow');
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
    JSON.stringify({ error: { type: 'invalid_request_error', message: 'context_length_exceeded private prompt' } }),
    JSON.stringify({ error: { code: 'secret-fixture-key', type: 'private_type', message: 'private prompt' } }),
    JSON.stringify({ error: [{ code: 'context_length_exceeded' }] }),
    '{"error":{"code":"context_length_exceeded"},"private":"' + 'x'.repeat(NATIVE_ADAPTER_ERROR_BODY_LIMIT) + '"}',
    '{"error":{"code":"context_length_exceeded"}',
  ])('keeps unproven or incomplete rejection reasons generic (%#)', async body => {
    const fetchImpl = vi.fn(async () => new Response(body, { status: 400, headers: { 'content-type': 'application/json' } }));
    const send = createPiProviderFetch({ row, providerId: 'together', apiKey: 'fixture-key', fetchImpl });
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

    // user 消息的 content 为 null:Chat Completions 桥接无法翻译,抛确定性错误。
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
  /** Rejects exactly like the real upstream when the conversation header is missing. */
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

// The new protocol probe may opt into a larger reasoning budget; old callers must not change.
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

// #16250: Pi's openai-responses / azure-openai-responses adapters pack `${call_id}|${item_id}`
// into ToolCall.id. Copilot emits 428-byte fc_* item IDs, which previously inflated Codex
// call_id to 458 bytes (> 256-byte gRPC code-mode host limit).
describe('Pi Responses composite tool call ID boundary (#16250)', () => {
  const shortCallId = (suffix: string) => `call_${suffix.padEnd(24, '0')}`;
  const longItemId = (suffix: string) => `fc_${suffix.padEnd(425, 'x')}`;
  const sse = (events: unknown[]) => events
    .map(event => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
  const parseSse = (raw: string) => raw
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)) as Record<string, unknown>);

  it('splits composite Pi Responses IDs cleanly across boundary shapes', () => {
    const callId = shortCallId('1a2b');
    const itemId = longItemId('1a2b');
    expect(Buffer.byteLength(callId, 'utf8')).toBe(29);
    expect(Buffer.byteLength(itemId, 'utf8')).toBe(428);
    expect(Buffer.byteLength(`${callId}|${itemId}`, 'utf8')).toBe(458);

    expect(splitPiResponsesToolCallId(`${callId}|${itemId}`)).toEqual({ callId, itemId });
    expect(splitPiResponsesToolCallId(callId)).toEqual({ callId });
    expect(splitPiResponsesToolCallId(`${callId}|undefined`)).toEqual({ callId });
    expect(splitPiResponsesToolCallId(`${callId}|`)).toEqual({ callId });
    expect(splitPiResponsesToolCallId(`|${itemId}`)).toEqual({ callId: `|${itemId}` });
    expect(splitPiResponsesToolCallId(`${callId}|fc_a|b`)).toEqual({ callId, itemId: 'fc_a|b' });
  });

  it('strips 428-byte Copilot item IDs from outbound call_id across parallel, custom, and sequential turns while replaying original upstream IDs', async () => {
    const call1 = shortCallId('exec1');
    const item1 = longItemId('exec1');
    const call2 = shortCallId('look2');
    const item2 = longItemId('look2');
    const call3 = shortCallId('exec3');
    const item3 = longItemId('exec3');
    const upstream = 'https://api.individual.githubcopilot.com';
    const row = {
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol',
      upstream,
      reasoning: true,
      efforts: ['low', 'medium', 'high'] as Array<'low' | 'medium' | 'high'>,
      execution: { pi: { api: 'openai-responses' as const } },
    };
    const sentRequests: Array<{ input: Array<Record<string, unknown>> }> = [];
    const responses = [
      // Turn 1: encrypted reasoning + parallel custom (exec) and function (lookup) calls.
      sse([
        { type: 'response.created', response: { id: 'resp_turn1' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_copilot_1', summary: [] } },
        { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Plan tool calls' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_copilot_1', summary: [{ type: 'summary_text', text: 'Plan tool calls' }], encrypted_content: 'enc_reasoning_1' } },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: item1, call_id: call1, name: 'exec', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"input":"text(1)"}' },
        { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: item1, call_id: call1, name: 'exec', arguments: '{"input":"text(1)"}' } },
        { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: item2, call_id: call2, name: 'lookup', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"key":"alpha"}' },
        { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: item2, call_id: call2, name: 'lookup', arguments: '{"key":"alpha"}' } },
        { type: 'response.completed', response: { id: 'resp_turn1', status: 'completed', output: [], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } },
      ]),
      // Turn 2: no reasoning item — exercises composite-ID-only native history persistence.
      sse([
        { type: 'response.created', response: { id: 'resp_turn2' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: item3, call_id: call3, name: 'exec', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"input":"text(2)"}' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: item3, call_id: call3, name: 'exec', arguments: '{"input":"text(2)"}' } },
        { type: 'response.completed', response: { id: 'resp_turn2', status: 'completed', output: [], usage: { input_tokens: 30, output_tokens: 8, total_tokens: 38 } } },
      ]),
      // Turn 3 (with history) and Turn 4 (without history carrier): final assistant message.
      sse([
        { type: 'response.created', response: { id: 'resp_turn3' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_final', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'All done.' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_final', role: 'assistant', content: [{ type: 'output_text', text: 'All done.' }] } },
        { type: 'response.completed', response: { id: 'resp_turn3', status: 'completed', output: [], usage: { input_tokens: 40, output_tokens: 4, total_tokens: 44 } } },
      ]),
      sse([
        { type: 'response.created', response: { id: 'resp_turn4' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fallback', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Fallback ok.' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fallback', role: 'assistant', content: [{ type: 'output_text', text: 'Fallback ok.' }] } },
        { type: 'response.completed', response: { id: 'resp_turn4', status: 'completed', output: [], usage: { input_tokens: 40, output_tokens: 4, total_tokens: 44 } } },
      ]),
    ];
    const send = createPiProviderFetch({
      row,
      providerId: 'github-copilot',
      catalogPresetId: 'github-copilot',
      copilotOAuth: true,
      apiKey: 'fixture-copilot-token',
      fetchImpl: async (_url, init) => {
        sentRequests.push(JSON.parse(String(init?.body)));
        return new Response(responses[sentRequests.length - 1]!, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const tools = [
      { type: 'custom', name: 'exec', description: 'Run code' },
      { type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
    ];
    const userInput = [{ role: 'user', content: [{ type: 'input_text', text: 'Run exec and lookup' }] }];

    // Turn 1
    const turn1Events = parseSse(await (await send('https://unused.invalid', {
      body: JSON.stringify({ model: row.id, input: userInput, tools, stream: true }),
    })).text());
    const addedTools = turn1Events
      .filter(ev => ev.type === 'response.output_item.added')
      .map(ev => ev.item as Record<string, unknown>)
      .filter(item => item.type === 'custom_tool_call' || item.type === 'function_call');
    const doneTools = turn1Events
      .filter(ev => ev.type === 'response.output_item.done')
      .map(ev => ev.item as Record<string, unknown>)
      .filter(item => item.type === 'custom_tool_call' || item.type === 'function_call');
    expect(addedTools.map(item => item.call_id)).toEqual([call1, call2]);
    expect(doneTools.map(item => item.call_id)).toEqual([call1, call2]);
    for (const item of [...addedTools, ...doneTools]) {
      expect(Buffer.byteLength(String(item.call_id), 'utf8')).toBe(29);
      expect(String(item.call_id)).not.toContain('|');
      expect(String(item.id)).toMatch(/^(?:ctc|fc)_[0-9a-f]{24}$/);
    }
    expect(turn1Events.some(ev => ev.type === 'response.custom_tool_call_input.delta' && ev.delta === 'text(1)')).toBe(true);
    expect(turn1Events.some(ev => ev.type === 'response.custom_tool_call_input.done' && ev.input === 'text(1)')).toBe(true);
    expect(turn1Events.some(ev => ev.type === 'response.function_call_arguments.delta' && ev.delta === '{"key":"alpha"}')).toBe(true);
    expect(turn1Events.some(ev => ev.type === 'response.function_call_arguments.done' && ev.arguments === '{"key":"alpha"}')).toBe(true);

    // Claude bridge SseTranslator also receives clean 29-byte tool_use IDs.
    const anthropicTranslator = new SseTranslator(row.id);
    const anthropicEvents = [
      ...turn1Events.flatMap(ev => anthropicTranslator.push(ev)),
      ...anthropicTranslator.finish(),
    ];
    const toolUseIds = anthropicEvents
      .filter(ev => ev.event === 'content_block_start' && (ev.data.content_block as { type?: string })?.type === 'tool_use')
      .map(ev => (ev.data.content_block as { id?: string }).id);
    expect(toolUseIds).toEqual([call2]);

    const turn1Final = (turn1Events.find(ev => ev.type === 'response.completed')?.response as { output: Array<Record<string, unknown>> });
    expect(turn1Final.output.some(item => String(item.encrypted_content).startsWith('cindy-pi-history-v1:'))).toBe(true);

    // Turn 2: return tool outputs in reverse order to verify pairing by call_id, not position.
    const turn2Input = [
      ...userInput,
      ...turn1Final.output,
      { type: 'function_call_output', call_id: call2, output: 'alpha-value' },
      { type: 'custom_tool_call_output', call_id: call1, output: '1' },
    ];
    const turn2Events = parseSse(await (await send('https://unused.invalid', {
      body: JSON.stringify({ model: row.id, input: turn2Input, tools, stream: true }),
    })).text());
    const upstreamTurn2 = sentRequests[1]!.input;
    expect(upstreamTurn2).toContainEqual(expect.objectContaining({ type: 'reasoning', id: 'rs_copilot_1', encrypted_content: 'enc_reasoning_1' }));
    expect(upstreamTurn2).toContainEqual(expect.objectContaining({ type: 'function_call', id: item1, call_id: call1, name: 'exec' }));
    expect(upstreamTurn2).toContainEqual(expect.objectContaining({ type: 'function_call', id: item2, call_id: call2, name: 'lookup' }));
    const turn2Outputs = upstreamTurn2.filter(item => item.type === 'function_call_output');
    expect(turn2Outputs).toEqual([
      { type: 'function_call_output', call_id: call2, output: 'alpha-value' },
      { type: 'function_call_output', call_id: call1, output: '1' },
    ]);

    const turn2Final = (turn2Events.find(ev => ev.type === 'response.completed')?.response as { output: Array<Record<string, unknown>> });
    const turn2Call = turn2Final.output.find(item => item.type === 'custom_tool_call')!;
    expect(turn2Call.call_id).toBe(call3);
    expect(turn2Final.output.some(item => String(item.encrypted_content).startsWith('cindy-pi-history-v1:'))).toBe(true);

    // Turn 3: sequential follow-up carries both rounds' original 428-byte item IDs and clean outputs.
    const turn3Input = [
      ...turn2Input,
      ...turn2Final.output,
      { type: 'custom_tool_call_output', call_id: call3, output: '2' },
    ];
    const turn3Text = await (await send('https://unused.invalid', {
      body: JSON.stringify({ model: row.id, input: turn3Input, tools, stream: true }),
    })).text();
    expect(turn3Text).toContain('All done.');
    const upstreamTurn3 = sentRequests[2]!.input;
    expect(upstreamTurn3).toContainEqual(expect.objectContaining({ type: 'function_call', id: item3, call_id: call3, name: 'exec' }));
    expect(upstreamTurn3.filter(item => item.type === 'function_call_output')).toEqual([
      { type: 'function_call_output', call_id: call2, output: 'alpha-value' },
      { type: 'function_call_output', call_id: call1, output: '1' },
      { type: 'function_call_output', call_id: call3, output: '2' },
    ]);

    // Turn 4: replay with history carrier stripped still pairs cleanly with zero synthetic duplicates.
    const strippedInput = turn3Input.filter(item => !String((item as Record<string, unknown>).encrypted_content ?? '').startsWith('cindy-pi-history-v1:'));
    const turn4Text = await (await send('https://unused.invalid', {
      body: JSON.stringify({ model: row.id, input: strippedInput, tools, stream: true }),
    })).text();
    expect(turn4Text).toContain('Fallback ok.');
    expect(sentRequests[3]!.input.filter(item => item.type === 'function_call_output')).toEqual([
      { type: 'function_call_output', call_id: call2, output: 'alpha-value' },
      { type: 'function_call_output', call_id: call1, output: '1' },
      { type: 'function_call_output', call_id: call3, output: '2' },
    ]);
  });

  it('strips composite item IDs on azure-openai-responses and preserves literal IDs on openai-completions', async () => {
    const azureCall = shortCallId('azure');
    const azureItem = longItemId('azure');
    const azureRow = {
      id: 'gpt-6.2-sol',
      name: 'Azure Sol',
      upstream: 'https://fixture.openai.azure.com/openai/v1',
      execution: { pi: { api: 'azure-openai-responses' as const } },
    };
    const azureSend = createPiProviderFetch({
      row: azureRow,
      providerId: 'azure-openai-responses',
      apiKey: 'fixture-azure-key',
      fetchImpl: async () => new Response(sse([
        { type: 'response.created', response: { id: 'resp_az' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: azureItem, call_id: azureCall, name: 'ping', arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: azureItem, call_id: azureCall, name: 'ping', arguments: '{}' } },
        { type: 'response.completed', response: { id: 'resp_az', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } },
      ]), { headers: { 'content-type': 'text/event-stream' } }),
    });
    const azureEvents = parseSse(await (await azureSend('https://unused.invalid', {
      body: JSON.stringify({ model: azureRow.id, input: 'ping', tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }], stream: true }),
    })).text());
    const azureFinal = azureEvents.find(ev => ev.type === 'response.completed')?.response as { output: Array<Record<string, unknown>> };
    expect(azureFinal.output.find(item => item.type === 'function_call')?.call_id).toBe(azureCall);

    // Non-Responses Chat Completions must preserve ordinary and pipe-containing tool IDs verbatim.
    const chatRow = {
      id: 'chat-fixture',
      name: 'Chat Fixture',
      upstream: 'https://chat.example/v1',
      execution: { pi: { api: 'openai-completions' as const } },
    };
    const chatSent: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const chatCalls = ['plain_call_1', 'provider|opaque_2'];
    const chatFrames = [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: chatCalls.map((id, index) => ({
        index, id, type: 'function', function: { name: 'ping', arguments: '{}' },
      })) } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
    const chatSend = createPiProviderFetch({
      row: chatRow,
      providerId: 'chat-provider',
      apiKey: 'fixture-chat-key',
      fetchImpl: async (_url, init) => {
        chatSent.push(JSON.parse(String(init?.body)));
        return new Response(chatSent.length === 1 ? chatFrames : reply, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const chatTurn1 = parseSse(await (await chatSend('https://unused.invalid', {
      body: JSON.stringify({ model: chatRow.id, input: 'ping', tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }], stream: true }),
    })).text());
    const chatFinal = chatTurn1.find(ev => ev.type === 'response.completed')?.response as { output: Array<Record<string, unknown>> };
    expect(chatFinal.output.filter(item => item.type === 'function_call').map(item => item.call_id)).toEqual(chatCalls);
    expect(chatFinal.output.some(item => String(item.encrypted_content ?? '').startsWith('cindy-pi-history-v1:'))).toBe(false);
    await (await chatSend('https://unused.invalid', {
      body: JSON.stringify({
        model: chatRow.id,
        input: [
          { role: 'user', content: 'ping' },
          ...chatFinal.output,
          { type: 'function_call_output', call_id: chatCalls[0], output: 'ok1' },
          { type: 'function_call_output', call_id: chatCalls[1], output: 'ok2' },
        ],
        tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
        stream: true,
      }),
    })).text();
    const sentToolMessages = chatSent[1]!.messages.filter(m => m.role === 'tool');
    expect(sentToolMessages.map(m => m.tool_call_id)).toEqual(chatCalls);
  });
});
