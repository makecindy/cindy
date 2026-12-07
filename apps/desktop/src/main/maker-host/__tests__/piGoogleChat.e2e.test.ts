/**
 * #10200: static native-Google route tests miss dynamically discovered Chat models.
 * E2E tier: production catalog builder -> PiAgent models.json -> official Pi binary
 * -> strict loopback Chat server -> translated text/error/done. No real account.
 * Only the destination is redirected after building the official Google spec;
 * model parameters and the production serializer are not mocked.
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { PiAgent } from '../../../../../../packages/maker-core/src/agents/pi/index.js';
import type { AgentDeps, AgentSessionHandle } from '../../../../../../packages/maker-core/src/agents/base-agent.js';
import type { AgentEvent } from '../../../../../../packages/maker-core/src/types/events.js';
import type { Logger } from '../../../../../../packages/maker-core/src/interfaces/logger.js';
import { buildPiNativeProvidersFromConfigs } from '../pi-native-catalog.js';
import { applyExistingModelLocalPatch, sanitizeModelCatalogOverrides } from '../model-plane/localCatalogOverrides.js';

const binary = process.env.CINDY_TEST_PI_BINARY ?? path.resolve('../../apps/pi-bin',
  `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'pi.exe' : 'pi');
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };

// #15133, E2E: production config -> PiAgent -> real Pi Responses parser -> read
// receipt. Chat/native-Google tests cannot expose malformed Responses events.
// Minimum failure: only function_call_arguments.done.arguments is omitted;
// valid arguments must still execute exactly once and reach the next request.
// Other non-string types share this failure result and stay in the unit matrix.
it.skipIf(!existsSync(binary)).each(['valid', 'missing'] as const)(
  'diagnoses native Responses function arguments: %s', async mode => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-responses-arguments-'));
    const file = path.join(root, 'sample.txt');
    writeFileSync(file, 'responses-tool-receipt');
    const requests: Array<{ input: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      const call = { id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: 'read',
        arguments: JSON.stringify({ path: file }) };
      const message = { id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: 'fixture-ok', annotations: [] }] };
      const toolTurn = requests.length === 1;
      const response = { id: `resp_fixture_${requests.length}`, object: 'response', created_at: 1,
        model: body.model, status: 'completed', output: toolTurn ? [call] : [message],
        usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      const frames = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        ...(toolTurn ? [
          { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
          { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: call.arguments },
          { type: 'response.function_call_arguments.done', output_index: 0, item_id: call.id,
            ...(mode === 'missing' ? {} : { arguments: call.arguments }) },
          { type: 'response.output_item.done', output_index: 0, item: call },
        ] : [
          { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [] } },
          { type: 'response.output_item.done', output_index: 0, item: message },
        ]),
        { type: 'response.completed', response },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      frames.forEach((frame, sequence_number) => res.write(
        `event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number })}\n\n`,
      ));
      res.end();
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
      const native = buildPiNativeProvidersFromConfigs([{ id: 'responses-fixture', name: 'Responses', runtimes: { pi: {
        baseUrl: endpoint + '/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'gemini-3.7-flash', name: 'Fixture Gemini' }],
      } } }], () => 'fixture-key');
      handle = await new PiAgent({ binaryPath: binary, logger, runtimeConfig: { endpoint },
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        resolvePiAgentHome: () => path.join(root, 'agent'), resolvePiGlobalContextHome: () => root,
        resolvePiNativeProviders: async () => native,
      }).startSession({ sessionId: 'responses-arguments', workingDir: root, providerId: native.providers[0].id,
        model: 'gemini-3.7-flash', permissionMode: 'bypassPermissions' });
      await handle.send({ type: 'user', content: 'Read sample.txt then reply fixture-ok' });
      const events: AgentEvent[] = [];
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'done') break;
      }
      if (mode === 'valid') {
        expect(events.at(-1)?.data).toMatchObject({ status: 'completed' });
        expect(events.filter(event => event.type === 'tool_use')).toHaveLength(1);
        expect(requests).toHaveLength(2);
        expect(JSON.stringify(requests[1].input)).toContain('responses-tool-receipt');
      } else {
        expect(events.at(-1)?.data).toMatchObject({ status: 'failed' });
        expect(events.filter(event => event.type === 'error').map(event => event.data)).toEqual([
          expect.objectContaining({ message: expect.stringContaining(
            'response.function_call_arguments.done: arguments must be a string',
          ) }),
        ]);
        expect(requests).toHaveLength(1);
        expect(events.some(event => event.type === 'tool_use' || event.type === 'tool_result')).toBe(false);
      }
    } finally {
      try { await handle?.close(); } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000,
);

// #15368 / #16442: capture the actual Pi process's HTTP body, including its
// default, live effort changes and the first turn after switching or resuming.
it.skipIf(!existsSync(binary)).each(['minimax-cn', 'minimax-global'])(
  'sends MiniMax-M4 Messages efforts and limits through the %s preset', async presetId => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-minimax-output-'));
  const seen: Array<{ model: string; maxTokens: number; path?: string; thinking: unknown; effort?: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({ model: body.model, maxTokens: body.max_tokens, path: req.url?.split('?')[0],
      thinking: body.thinking, effort: body.output_config?.effort });
    if (presetId === 'minimax-cn' && body.model === 'MiniMax-M4' && body.max_tokens > 262_144) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
        type: 'error', error: { type: 'invalid_request_error', message: 'max tokens > 262144 (2013)' },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: body.model,
        content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  let handle: AgentSessionHandle | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === presetId)!;
    const runtime = preset.runtimes.pi!;
    const config = { id: 'saved-minimax', name: preset.name, runtimes: { pi: {
      ...runtime, catalogPresetId: preset.id,
      models: runtime.models.filter(model => ['MiniMax-M3', 'MiniMax-M4'].includes(model.id))
        .map(model => presetId === 'minimax-cn' ? model : { id: model.id, name: model.name }),
    } } };
    const projected = buildUserProvider(config, BUNDLED_CATALOG);
    for (const model of projected.models.pi!) {
      model.contextWindow = 1_048_576;
      model.maxOutput = 512_000;
    }
    const native = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
      { ...BUNDLED_CATALOG, providers: [projected] });
    const provider = native.providers[0];
    expect(provider.models.map(model => model.contextWindow)).toEqual([1_048_576, 1_048_576]);
    provider.baseUrl = endpoint + '/anthropic';
    const agent = new PiAgent({
      binaryPath: binary, logger, runtimeConfig: { endpoint },
      auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      resolvePiAgentHome: () => path.join(root, 'agent'), resolvePiGlobalContextHome: () => root,
      resolvePiNativeProviders: async () => native,
    });
    const m4 = projected.models.pi!.find(model => model.id === 'MiniMax-M4')!;
    expect(m4.defaultEffort).toBe('max');
    expect(m4.thinkingToggle).not.toBe(true);
    handle = await agent.startSession({ sessionId: 'minimax-switch', workingDir: root, providerId: provider.id,
      model: m4.id });
    async function turn(session: AgentSessionHandle) {
      const before = seen.length;
      await session.send({ type: 'user', content: 'Reply OK' });
      for await (const event of session.events()) {
        if (event.type === 'done') {
          expect(event.data).toMatchObject({ status: 'completed' });
          break;
        }
      }
      expect(seen).toHaveLength(before + 1);
      return seen.at(-1)!;
    }
    const expected = { path: '/anthropic/v1/messages', model: m4.id, thinking: { type: 'adaptive' },
      maxTokens: presetId === 'minimax-cn' ? 262_144 : 512_000 };
    expect(await turn(handle)).toMatchObject({ ...expected, effort: 'max' });
    await expect(handle.setThinkingEnabled!(false)).rejects.toThrow('requires thinking');
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      await handle.setEffort!(effort);
      expect(await turn(handle)).toMatchObject({ ...expected, effort });
    }
    await handle.setModel!('MiniMax-M3', { providerId: provider.id, thinkingEnabled: false });
    expect(await turn(handle)).toMatchObject({ model: 'MiniMax-M3', maxTokens: 512_000 });
    await handle.setModel!(m4.id, { providerId: provider.id });
    expect(await turn(handle)).toMatchObject({ ...expected, effort: 'max' });
    await handle.setModel!(m4.id, { providerId: provider.id, effort: 'xhigh' });
    expect(await turn(handle)).toMatchObject({ ...expected, effort: 'xhigh' });
    const resumeSessionId = handle.id;
    await handle.close();
    handle = await agent.startSession({ sessionId: 'minimax-switch', workingDir: root, providerId: provider.id,
      model: m4.id, resumeSessionId, effort: 'xhigh', thinkingEnabled: false });
    expect(await turn(handle)).toMatchObject({ ...expected, effort: 'xhigh' });
  } finally {
    try { await handle?.close(); } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 30_000);

// #10434, E2E: the native map alone cannot prove that a UI switch with no
// intensity default survives startup, off and on again in the actual Pi SDK.
describe.skipIf(!existsSync(binary))('MiMo thinking switch through real Pi', () => {
  it('sends enabled, disabled and enabled without reasoning_effort', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-mimo-switch-'));
    const workingDir = path.join(root, 'work');
    mkdirSync(workingDir);
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: 'fixture-ok' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ]) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: body.model, choices: [choice] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
      const config = { id: 'mimo-fixture', name: 'MiMo', runtimes: { pi: {
        baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', wireProtocol: 'openai-chat' as const,
        piCatalogProviderId: 'xiaomi-token-plan-cn', models: [{ id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro' }],
      } } };
      const projected = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      expect(projected.models.pi![0]).toMatchObject({ thinkingToggle: true, efforts: [], defaultEffort: null });
      const native = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
        { ...BUNDLED_CATALOG, providers: [projected] });
      const provider = native.providers[0];
      // Redirect only the destination. Preserve the production model, adapter,
      // capabilities and native level map; no real account or paid request.
      provider.baseUrl = `${endpoint}/v1`;
      const deps: AgentDeps = {
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' as const }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        binaryPath: binary, logger, runtimeConfig: { endpoint },
        resolvePiAgentHome: () => path.join(root, 'agent'), resolvePiGlobalContextHome: () => root,
        resolvePiNativeProviders: async () => native,
      };
      handle = await new PiAgent(deps).startSession({ sessionId: 'mimo-switch', workingDir,
        providerId: provider.id, model: 'mimo-v2.6-pro', thinkingEnabled: true });
      for (const enabled of [undefined, false, true]) {
        if (enabled !== undefined) await handle.setThinkingEnabled!(enabled);
        const events: AgentEvent[] = [];
        const collected = (async () => {
          for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'Hello' });
        await collected;
        expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'completed' });
      }
      expect(requests.map(body => body.thinking)).toEqual([
        { type: 'enabled' }, { type: 'disabled' }, { type: 'enabled' },
      ]);
      for (const body of requests) expect(body).not.toHaveProperty('reasoning_effort');
    } finally {
      try { await handle?.close(); } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000);
});

describe.skipIf(!existsSync(binary))('Google Chat launch through real Pi', () => {
  // #15028, E2E: only the SDK request proves which version path an inherited
  // model endpoint produces. Exercise both models on one saved connection.
  it.each(['native-gemini', 'chat'])('streams %s on its own protocol path', async model => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-pi-protocol-'));
    const seen: string[] = [];
    const expected = model === 'chat' ? '/v1/chat/completions'
      : '/v1beta/models/native-gemini:streamGenerateContent?alt=sse';
    const server = createServer((req, res) => {
      req.resume();
      seen.push(req.url ?? '');
      if (req.url !== expected) {
        res.writeHead(404).end('Unknown fixture route');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = model === 'chat'
        ? { choices: [{ index: 0, delta: { content: 'fixture-ok' }, finish_reason: 'stop' }] }
        : { candidates: [{ content: { role: 'model', parts: [{ text: 'fixture-ok' }] }, finishReason: 'STOP' }] };
      res.end(`data: ${JSON.stringify(chunk)}\n\n` + (model === 'chat' ? 'data: [DONE]\n\n' : ''));
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
      const config = { id: 'mixed', name: 'Mixed', runtimes: { pi: {
        baseUrl: endpoint + '/v1', wireProtocol: 'openai-chat' as const,
        models: [{ id: 'native-gemini', name: 'Gemini', api: 'google-generative-ai' as const }, { id: 'chat', name: 'Chat' }],
      } } };
      const native = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key');
      handle = await new PiAgent({
        binaryPath: binary, logger, runtimeConfig: { endpoint },
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        resolvePiAgentHome: () => path.join(root, 'agent'), resolvePiGlobalContextHome: () => root,
        resolvePiNativeProviders: async () => native,
      }).startSession({ sessionId: 'mixed-gateway', workingDir: root, providerId: native.providers[0].id, model });
      await handle.send({ type: 'user', content: 'Hello' });
      const events: AgentEvent[] = [];
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'done') break;
      }
      expect(seen).toEqual([expected]);
      expect(events.at(-1)?.data).toMatchObject({ status: 'completed' });
      expect(events.some(event => event.type === 'text' && JSON.stringify(event.data).includes('fixture-ok'))).toBe(true);
    } finally {
      try { await handle?.close(); } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it.each([
    { status: 200, staleRoute: false },
    // #10225: the route resolver drops this legacy path before the request.
    { status: 200, staleRoute: true },
    { status: 400, staleRoute: false },
    { status: 401, staleRoute: false },
    // #11023: the private gateway URL is intentionally unavailable. The strict
    // loopback reproduces its reported store rejection without a paid endpoint.
    { status: 200, staleRoute: false, customGateway: true },
    // #12771: a second connection offering the same model retains native wire defaults.
    { status: 200, staleRoute: false, customGateway: true, neighbor: true },
  ])('settles HTTP $status (stale route: $staleRoute, custom: $customGateway, neighbor: $neighbor)', async ({ status, staleRoute, customGateway, neighbor }) => {
    const strictGateway = customGateway && !neighbor;
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-google-chat-'));
    const agentHome = path.join(root, 'agent');
    const workingDir = path.join(root, 'work');
    mkdirSync(workingDir);
    // #11108: production override -> real Pi -> paired, bounded wire IDs.
    const fixture = path.join(workingDir, 'fixture.txt');
    writeFileSync(fixture, 'fixture');
    const longId = 'call_' + 'a'.repeat(2000);
    const requests: Array<{ url: string; body: Record<string, unknown>; status: number }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const hasStore = Object.hasOwn(body, 'store');
      const rejectsRetention = strictGateway && Object.hasOwn(body, 'prompt_cache_retention');
      const code = rejectsRetention ? 422 : hasStore && !neighbor ? 400 : status;
      requests.push({ url: req.url ?? '', body, status: code });
      if (code !== 200) {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code, status: code === 401 ? 'UNAUTHENTICATED' : 'INVALID_ARGUMENT',
          message: rejectsRetention ? 'extra_forbidden: body.prompt_cache_retention'
            : hasStore ? 'Invalid JSON payload received. Unknown name "store": Cannot find field.'
            : code === 401 ? 'API key not valid. Please pass a valid API key.' : 'Missing required field: messages.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (strictGateway && requests.length === 1) {
        for (const choice of [
          { index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0,
            id: longId, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: fixture }) },
          }] }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: 'tool_calls' },
        ]) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
          model: body.model, choices: [choice] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: 'fixture-ok' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ]) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: body.model, choices: [choice] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
      const official = 'https://generativelanguage.googleapis.com/v1beta/openai';
      const upstream = customGateway ? 'https://truefoundry.example.invalid/v1' : official;
      const modelId = customGateway ? 'production-chat' : 'gemini-3.8-flash';
      const config = { id: neighbor ? 'adjacent-fixture' : 'google-fixture', name: 'Google', runtimes: { pi: {
        ...(!customGateway ? { catalogPresetId: 'google-gemini-api' } : {}),
        baseUrl: upstream, wireProtocol: 'openai-chat' as const,
        models: [{ id: modelId, name: modelId,
          ...(customGateway ? { reasoning: true, reasoningEfforts: ['xhigh' as const], reasoningDefaultEffort: 'xhigh' as const } : {}),
          ...(staleRoute ? {
          api: 'openai-completions' as const,
          route: { baseUrl: 'https://stale.example/v1', wireProtocol: 'anthropic-messages' as const,
            requestPath: '/custom/messages' },
        } : {}) }],
      } } };
      const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider(config)] };
      if (customGateway) {
        const custom = catalog.providers.at(-1)!;
        // The persisted local override is sanitized and projected through the
        // production catalog path, not injected into Pi's generated models.json.
        const parsed = sanitizeModelCatalogOverrides({ patches: {
          [`google-fixture:${modelId}`]: { perAgent: { pi: {
            supportsLongCacheRetention: false, supportsStore: false, maxToolCallIdLength: 64,
          } } },
        } });
        expect(parsed.invalid).toEqual([]);
        custom.models.pi = custom.models.pi!.map(model =>
          applyExistingModelLocalPatch(custom.id, 'pi', model, parsed.overrides));
      }
      const native = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined, catalog);
      const provider = native.providers[0];
      expect(provider.models[0].api ?? provider.api).toBe('openai-completions');
      expect(provider.models[0].baseUrl ?? provider.baseUrl).toBe(upstream);
      // Keep the selected API, model and compat intact; route the HTTP test only to loopback.
      provider.baseUrl = `${endpoint}/v1beta/openai`;
      const deps: AgentDeps = {
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' as const }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {},
          getAuthEnv: async () => ({}) },
        binaryPath: binary, logger, runtimeConfig: { endpoint },
        resolvePiAgentHome: () => agentHome,
        resolvePiGlobalContextHome: () => root,
        resolvePiNativeProviders: async () => native,
      };
      handle = await new PiAgent(deps).startSession({ sessionId: `google-chat-${status}`, workingDir,
        providerId: provider.id, model: modelId, permissionMode: 'bypassPermissions' });
      const runtimeDir = path.join(agentHome, 'run-tmp');
      const configHome = readdirSync(runtimeDir).map(name => path.join(runtimeDir, name))
        .find(dir => existsSync(path.join(dir, 'models.json')))!;
      const serialized = JSON.parse(readFileSync(path.join(configHome, 'models.json'), 'utf8'));
      const events: AgentEvent[] = [];
      const collected = (async () => {
        for await (const event of handle!.events()) {
          events.push(event);
          if (event.type === 'done') break;
        }
      })();
      const started = performance.now();
      await handle.send({ type: 'user', content: 'Hello' });
      await collected;
      const elapsedMs = performance.now() - started;
      expect(requests.map(request => ({ url: request.url, hasStore: Object.hasOwn(request.body, 'store'),
        status: request.status })), JSON.stringify(events.filter(event => event.type === 'error' || event.type === 'done')))
        .toEqual(Array.from({ length: strictGateway ? 2 : 1 }, () => ({ url: '/v1beta/openai/chat/completions', hasStore: !!neighbor, status })));
      if (neighbor) {
        expect(requests[0].body).toMatchObject({ store: false, prompt_cache_retention: '24h' });
      } else {
        expect(serialized.providers[provider.id].models[0].compat.supportsStore).toBe(false);
      }
      if (strictGateway) {
        expect(serialized.providers[provider.id].models[0].compat.maxToolCallIdLength).toBe(64);
        const messages = requests[1].body.messages as Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
        const callId = messages.flatMap(message => message.tool_calls ?? [])[0].id;
        expect(callId.length).toBeLessThanOrEqual(64);
        expect(messages.find(message => message.role === 'tool')?.tool_call_id).toBe(callId);
        expect(requests[0].body).toMatchObject({ model: modelId, reasoning_effort: 'xhigh' });
        expect(requests[0].body.tools).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'function' }),
        ]));
      }
      if (status === 200) {
        expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'completed' });
        expect(events.some(event => event.type === 'text' && JSON.stringify(event.data).includes('fixture-ok'))).toBe(true);
      } else {
        expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'failed' });
        expect(events.some(event => event.type === 'error' && JSON.stringify(event.data)
          .includes(status === 401 ? 'API key not valid' : 'Missing required field'))).toBe(true);
      }
      // Event completion, not a sleep: a 4xx must not enter the six-retry backoff.
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      try {
        await handle?.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
