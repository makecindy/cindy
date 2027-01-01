import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as streamChat } from '@earendil-works/pi-ai/api/openai-completions';

import { BUNDLED_CATALOG, PROVIDER_MODEL_CATALOG, providerModelRecord, buildUserProvider, providerPresetOAuth, providerPresetOAuthRuntimes, parseModelsListResponse, mergeDiscoveredRuntimeModels, type Catalog } from '@cindy/model-providers';
import { presetConnectionRuntime } from '../../../shared/presetConnectionRuntime.js';

vi.mock('../managed-skills.js', () => ({
  listCindyManagedSkills: async () => [],
  cindyManagedSkillRoots: async () => [],
}));
vi.mock('../model-discovery/xai.js', () => ({
  discardXaiModelsDiskCache: vi.fn(async () => {}),
}));
vi.mock('../../subscription-accounts/legacyAccountAccess.js', () => ({
  legacyCodexAccountCanRun: () => false,
  openAiRouteAllowsModel: () => false,
  setLegacyCodexAccountPaused: () => { throw new Error('Account mutation is outside this provider fixture'); },
}));

vi.mock('../grok-oauth-login.desktop.js', () => ({
  hasGrokOAuthLogin: () => true,
}));

vi.mock('../anthropic-compat-proxy-host.js', () => ({
  getClaudeEndpoint: () => 'http://127.0.0.1:18765',
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/cindy-pi-native-provider-test',
  },
}));

import {
  buildXaiPiNativeProvider,
  createPiSubscriptionConnectionReader,
  buildPiNativeProvidersFromConfigs,
  buildPiSubscriptionNativeProviders,
  getCachedPiGoogleAiUltraModels,
  mergePiNativeProviderResults,
  parsePiBundledGoogleAiUltraModel,
  parsePiListModels,
  PI_XAI_COMPAT_FORWARD_PORT,
  piNativeKeyEnvVar,
  piNativeModelId,
  readPiBundledModels,
  readPiGoogleAiUltraModels,
  resolvePiBundledApiByModelId,
  resolvePiBundledModelById,
  resolvePiCindyGatewayModelApi,
  resolvePiCindyGatewayModelSpec,
  pruneAnthropicCompatForGateway,
  type PiBundledModelInfo,
} from '../pi-host.js';
import * as gatewayModelCatalog from '../pi-gateway-model-catalog.js';
import { getActiveCatalog, setActiveCatalog, setCustomProviderConfigs, setCustomProviders, setDiscoveredCodexModels, setXdGatewayModels, setXaiDiscoveredModels, setLocalCatalogOverrides } from '../active-catalog.js';
import { buildEmptyManagedOllamaProvider, toPlainRuntimeModel, toQwenRuntimeModel } from '../../local-model-runtime/managedOllamaProvider.js';
import { EMPTY_MODEL_CATALOG_OVERRIDES, applyExistingModelLocalPatch, sanitizeModelCatalogOverrides } from '../model-plane/localCatalogOverrides.js';
import { deriveAvailableModels, resolvePiRuntimeModelDescriptor } from '../catalog-to-descriptors.js';

it('projects manual levels, automatic levels and a binary Pi toggle from the active catalog', () => {
  const cfg = {
    id: 'local-test', name: 'Local', auth: { method: 'none' as const },
    runtimes: { pi: { baseUrl: 'http://127.0.0.1:11434/v1', wireProtocol: 'openai-chat' as const, models: [
      toPlainRuntimeModel('unknown'),
      toPlainRuntimeModel('levels', 8192, { kind: 'levels', efforts: ['low', 'high'], defaultEffort: 'high' }),
      toPlainRuntimeModel('binary', 8192, { kind: 'toggle' }),
      toPlainRuntimeModel('disabled', 8192, { kind: 'unsupported' }),
    ] } },
  };
  const provider = buildUserProvider(cfg, BUNDLED_CATALOG);
  const resolve = () => buildPiNativeProvidersFromConfigs([cfg], () => null, undefined, undefined, getActiveCatalog()).providers[0].models;
  try {
    setCustomProviders([provider]);
    const automatic = resolve();
    expect(automatic[0].reasoning).toBe(false);
    expect(automatic[1]).toMatchObject({ reasoning: true, thinkingLevelMap: { low: 'low', medium: null, high: 'high' } });
    expect(automatic[2]).toMatchObject({ reasoning: true, thinkingLevelMap: { off: 'none', xhigh: 'medium' } });
    expect(automatic[3].reasoning).toBe(false);
    const patch = (id: string) => encodeURIComponent(provider.id) + ':' + id;
    setLocalCatalogOverrides(sanitizeModelCatalogOverrides({ version: 1, patches: {
      [patch('unknown')]: { perAgent: { pi: { reasoningOverride: 'low-medium-high' } } },
      [patch('levels')]: { perAgent: { pi: { reasoningOverride: 'omit' } } },
      [patch('disabled')]: { perAgent: { pi: { reasoningOverride: 'low-high' } } },
    } }).overrides);
    const manual = resolve();
    expect(manual[0]).toMatchObject({ reasoning: true, thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' } });
    expect(manual[1].reasoning).toBe(false);
    expect(manual[3].reasoning).toBe(false);
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    expect(resolve()).toEqual(automatic);
  } finally {
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    setCustomProviders([]);
  }
});

it.each(['qwen3.8:27b', 'qwen3.8:27b-mlx', 'qwen3.8:27b-mxfp8'])(
  'honors omit without losing managed Ollama defaults for %s', async id => {
    const cfg = buildEmptyManagedOllamaProvider();
    cfg.runtimes.pi!.models = [toQwenRuntimeModel(id, 8192)];
    const provider = buildUserProvider(cfg, BUNDLED_CATALOG);
    const resolve = () => buildPiNativeProvidersFromConfigs([cfg], () => null, undefined, undefined,
      getActiveCatalog()).providers[0].models[0];
    try {
      setCustomProviders([provider]);
      const automatic = resolve();
      expect(automatic).toMatchObject({
        reasoning: true, thinkingLevelMap: { off: 'off', xhigh: 'xhigh' },
        compat: { thinkingFormat: 'qwen-chat-template' },
      });
      setLocalCatalogOverrides(sanitizeModelCatalogOverrides({ version: 1, patches: {
        [encodeURIComponent(provider.id) + ':' + id]: { perAgent: { pi: { reasoningOverride: 'omit' } } },
      } }).overrides);
      const omitted = resolve();
      expect(omitted).toMatchObject({
        reasoning: false, thinkingLevelMap: { xhigh: null }, input: ['text', 'image'],
        contextWindow: 8192, maxTokens: 8191, samplingParams: automatic.samplingParams,
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
      });
      expect(omitted.compat).not.toHaveProperty('thinkingFormat');
      const model: Model<'openai-completions'> = {
        ...omitted, name: id, api: 'openai-completions', provider: provider.id, baseUrl: cfg.runtimes.pi!.baseUrl,
        reasoning: omitted.reasoning!, input: omitted.input!, contextWindow: omitted.contextWindow!,
        maxTokens: omitted.maxTokens!, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      expect(getSupportedThinkingLevels(model)).toEqual(['off']);
      for (const reasoning of [undefined, 'high'] as const) {
        const requests: unknown[] = [];
        const reply = await streamChat(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
          reasoning, apiKey: 'fixture', fetch: async (input, init) => {
            requests.push(await new Request(input, init).json());
            const chunks = [{ reasoning_content: 'service default' }, { content: 'answer' }]
              .map(delta => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n');
            return new Response(chunks.join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
          },
        }).result();
        expect(requests).toMatchObject([{ model: id, top_k: 20, top_p: 0.95 }]);
        for (const field of ['reasoning_effort', 'reasoning', 'thinking', 'think', 'enable_thinking', 'chat_template_kwargs']) {
          expect(requests[0]).not.toHaveProperty(field);
        }
        expect(reply.content).toMatchObject([{ type: 'thinking', thinking: 'service default' }, { type: 'text', text: 'answer' }]);
      }
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      expect(resolve()).toEqual(automatic);
    } finally {
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviders([]);
    }
  },
);

it.each([
  ['custom-ollama', 'qwen3.8:27b'],
  [buildEmptyManagedOllamaProvider().id, 'qwen3.8:latest'],
])('leaves %s / %s outside the managed Qwen profile', (providerId, id) => {
  const cfg = { ...buildEmptyManagedOllamaProvider(), id: providerId };
  cfg.runtimes.pi!.models = [toPlainRuntimeModel(id, 8192, { kind: 'toggle' })];
  const provider = buildUserProvider(cfg, BUNDLED_CATALOG);
  const [model] = buildPiNativeProvidersFromConfigs([cfg], () => null, undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [provider] }).providers[0].models;
  expect(model.thinkingLevelMap).toMatchObject({ off: 'none', xhigh: 'medium' });
  expect(model.compat).not.toHaveProperty('thinkingFormat');
  expect(model.samplingParams).toBeUndefined();
});

type Cfg = Parameters<typeof buildPiNativeProvidersFromConfigs>[0][number];

it.each([false, true])('projects only same-protocol discovered capabilities into selection and Pi launch (same=%s)', same => {
  const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
    { id: 'fixture-series-1', supported_endpoints: [same ? '/responses' : '/v1/messages'],
      context_window: 77777, supports_image_input: false,
      reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } },
    { id: 'fixture-series-2', supported_endpoints: ['/responses'] },
  ] }, 'https://api.individual.githubcopilot.com/models')!);
  const config = { id: 'fixture-connection', name: 'Copilot fixture', runtimes: { pi: {
    baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'openai-chat' as const,
    catalogPresetId: 'github-copilot', models,
  } } };
  const provider = buildUserProvider(config, BUNDLED_CATALOG);
  const catalog = { ...BUNDLED_CATALOG, providers: [provider] };
  const descriptor = resolvePiRuntimeModelDescriptor(catalog, provider.id, 'fixture-series-2');
  expect(descriptor).toMatchObject({ contextWindow: same ? 77777 : 500000, efforts: same ? ['high'] : [] });
  expect(descriptor?.supportsImageInput).toBe(same ? false : undefined);
  const native = buildPiNativeProvidersFromConfigs([config], () => 'fixture-invalid-key', undefined, undefined, catalog);
  expect(native.providers[0]?.models[1]).toMatchObject({ id: 'fixture-series-2', api: 'openai-responses',
    contextWindow: same ? 77777 : 500000, reasoning: same,
    thinkingLevelMap: { high: same ? 'high' : null },
  });
  expect(native.providers[0]?.models[1].input).toEqual(same ? ['text'] : undefined);
});

it('routes Nexus Auto through the Pi OAuth proxy with the bare model id and preset limits', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'fireworks-nexus')!;
  const runtime = providerPresetOAuthRuntimes(preset).pi!;
  const config = {
    id: 'nexus-test', name: preset.name,
    auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
    runtimes: { pi: presetConnectionRuntime(preset, 'pi', runtime.models) },
  };
  const projected = buildUserProvider(config, BUNDLED_CATALOG);
  expect(projected.agents).toEqual(['pi']);
  expect(projected.routing.pi).toMatchObject({
    upstream: 'https://api.fireworks.ai/inference/v1', authStrategy: 'oauth-token', wireProtocol: 'openai-chat',
  });
  const proxy = 'http://127.0.0.1:18765';
  const getKey = vi.fn(() => null);
  const provider = buildPiNativeProvidersFromConfigs([config], getKey, undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [projected] }, proxy).providers[0];
  expect(getKey).not.toHaveBeenCalled();
  expect(provider.models).toHaveLength(1);
  const native = provider.models[0];
  expect(native.baseUrl ?? provider.baseUrl).toBe(proxy);
  expect(native.api ?? provider.api).toBe('openai-completions');
  expect(native).toMatchObject({
    id: 'auto', contextWindow: 1_048_575, maxTokens: 131_072, input: ['text', 'image'], reasoning: true,
  });
  const model: Model<'openai-completions'> = {
    ...native, name: 'Nexus Auto', api: 'openai-completions', provider: provider.id, baseUrl: proxy,
    reasoning: native.reasoning!, input: native.input!, contextWindow: native.contextWindow!,
    maxTokens: native.maxTokens!, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const requests: unknown[] = [];
  await streamChat(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
    apiKey: 'fixture', fetch: async (input, init) => {
      requests.push(await new Request(input, init).json());
      return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    },
  }).result();
  expect(requests).toMatchObject([{ model: 'auto' }]);
});

it('sends the selected DeepSeek Flash effort through the MiniMax China subscription proxy', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
  const runtime = providerPresetOAuthRuntimes(preset).pi!;
  const id = 'DeepSeek-Flash';
  const config = {
    id: 'flash-subscription', name: preset.name,
    auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
    runtimes: { pi: { ...runtime, models: [{ id, name: id }] } },
  };
  const projected = buildUserProvider(config, BUNDLED_CATALOG);
  const proxy = 'http://127.0.0.1:18765';
  const provider = buildPiNativeProvidersFromConfigs([config], () => 'fixture', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [projected] }, proxy).providers[0];
  const native = provider.models[0];
  expect(native.baseUrl ?? provider.baseUrl).toBe(proxy);
  expect(native.api ?? provider.api).toBe('anthropic-messages');
  expect(native.requiredThinkingDefault).toBeUndefined();
  const model: Model<'anthropic-messages'> = {
    ...native, name: id, api: 'anthropic-messages', provider: provider.id, baseUrl: proxy,
    reasoning: native.reasoning!, input: native.input ?? ['text'], contextWindow: native.contextWindow!,
    maxTokens: native.maxTokens ?? 4096, cost: native.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  for (const reasoning of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
    const requests: unknown[] = [];
    await streamSimple(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
      reasoning, apiKey: 'fixture', fetch: async (input, init) => {
        requests.push(await new Request(input, init).json());
        return new Response('{}', { status: 400 });
      },
    }).result();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: id, thinking: { type: 'adaptive' }, output_config: { effort: reasoning } });
    expect(requests[0]).not.toHaveProperty('thinking.budget_tokens');
  }
});

it('keeps custom DeepSeek Flash routes on their configured thinking format', () => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
  const runtime = providerPresetOAuthRuntimes(preset).pi!;
  const config = {
    id: 'custom-flash', name: preset.name,
    auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
    runtimes: { pi: {
      ...runtime, baseUrl: 'https://relay.example/anthropic',
      models: [{ id: 'DeepSeek-Flash', name: 'Flash', reasoning: true, reasoningEfforts: ['high' as const] }],
    } },
  };
  const projected = buildUserProvider(config, BUNDLED_CATALOG);
  const provider = buildPiNativeProvidersFromConfigs([config], () => 'fixture', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [projected] }, 'http://127.0.0.1:18765').providers[0];
  expect(provider.models[0].reasoning).toBe(true);
  expect(provider.models[0].compat?.forceAdaptiveThinking).toBeUndefined();
});

it.each([
  ['minimax-cn', 'apiKey'], ['minimax-global', 'apiKey'],
  ['minimax-cn', 'oauth'], ['minimax-global', 'oauth'],
] as const)('serializes every declared M4 effort on %s with %s', async (id, method) => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === id)!;
  const runtime = (method === 'oauth' ? providerPresetOAuthRuntimes(preset) : preset.runtimes).pi!;
  const auth = method === 'oauth' ? { method, oauth: providerPresetOAuth(id)! } : { method };
  const config = { id: 'saved', name: preset.name, auth, runtimes: { pi: { ...runtime, catalogPresetId: id } } };
  const proxy = 'http://127.0.0.1:18765';
  const projected = buildUserProvider(config, BUNDLED_CATALOG);
  const provider = buildPiNativeProvidersFromConfigs([config], () => 'fixture', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [projected] }, proxy).providers[0];
  const native = provider.models.find(row => row.id === 'MiniMax-M4')!;
  expect(native.requiredThinkingDefault).toBe('max');
  expect(native.baseUrl ?? provider.baseUrl).toBe(method === 'oauth' ? proxy : runtime.baseUrl);
  const flash = provider.models.find(row => row.id === 'MiniMax-M3.1-Flash')!;
  expect(flash.compat?.forceAdaptiveThinking).toBe(true);
  expect(flash.requiredThinkingDefault).toBeUndefined();
  const model: Model<'anthropic-messages'> = {
    ...native, name: native.name!, api: 'anthropic-messages', provider: provider.id, baseUrl: native.baseUrl ?? provider.baseUrl,
    reasoning: native.reasoning!, input: native.input!, contextWindow: native.contextWindow!, maxTokens: native.maxTokens ?? 4096,
    cost: native.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
  expect(getSupportedThinkingLevels(model)).toEqual(efforts);
  for (const reasoning of efforts) {
    const requests: unknown[] = [];
    await streamSimple(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
      reasoning, apiKey: 'fixture', fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(await request.json());
        return new Response('{}', { status: 400 });
      },
    }).result();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: native.id, thinking: { type: 'adaptive' }, output_config: { effort: reasoning } });
    expect(requests[0]).not.toHaveProperty('thinking.budget_tokens');
  }
});

it.each([
  ['https://relay.example/anthropic', undefined],
  ['https://api.minimaxi.com/anthropic', '/custom/messages'],
  ['https://api.minimax.io/anthropic', '/custom/messages'],
] as const)('keeps custom M4 Messages routes independent (%s, %s)', (baseUrl, requestPath) => {
  const config: Cfg = { id: 'saved', name: 'Saved', runtimes: { pi: {
    baseUrl, requestPath, wireProtocol: 'anthropic-messages', piCatalogProviderId: 'minimax-cn',
    models: [{ id: 'MiniMax-M4', reasoning: true, reasoningEfforts: ['low', 'high'] }],
  } } };
  const spec = buildPiNativeProvidersFromConfigs([config], () => 'fixture').providers[0].models[0];
  expect(spec.compat?.forceAdaptiveThinking).not.toBe(true);
  expect(spec.requiredThinkingDefault).toBeUndefined();
});

it.each([
  ['https://api.minimaxi.com/anthropic', 32_768, 32_768],
  ['https://api.minimaxi.com/anthropic', undefined, 262_144],
  ['https://proxy.example/anthropic', undefined, undefined],
  ['https://api.minimax.io/anthropic', 512_000, 512_000],
] as const)('preserves the M4 output declaration on %s (%s)', (baseUrl, declared, expected) => {
  const config = { id: 'saved', name: 'Saved', runtimes: { pi: {
    baseUrl, wireProtocol: 'anthropic-messages' as const, models: [{ id: 'MiniMax-M4', name: 'MiniMax-M4' }],
  } } };
  const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  provider.models.pi![0].maxOutput = declared;
  const result = buildPiNativeProvidersFromConfigs([config], () => 'fixture', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [provider] });
  expect(result.providers[0].models[0].maxTokens).toBe(expected);
});

const catalogOf = (providers: unknown[]): Catalog =>
  ({ providers } as unknown as Catalog);

it.each(['xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp'])(
  'retains the %s native Pi on/off map behind the visible switch', source => {
    const row = PROVIDER_MODEL_CATALOG.providers[source].find(row => row.id === 'mimo-v2.6-pro')!;
    const config = { id: 'mimo-switch', name: 'MiMo', runtimes: { pi: {
      baseUrl: row.upstream, wireProtocol: 'openai-chat' as const, models: [{ id: row.id, name: row.name }],
    } } };
    const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const native = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
      { ...BUNDLED_CATALOG, providers: [provider] }).providers[0].models[0];
    expect(provider.models.pi![0]).toMatchObject({ thinkingToggle: true, efforts: [], defaultEffort: null });
    expect(native).toMatchObject({ reasoning: true, thinkingLevelMap: row.execution.pi.thinkingLevelMap,
      compat: { supportsReasoningEffort: false, thinkingFormat: 'deepseek' } });
  },
);

it('attributes native Pi per model endpoint without lending identity to another service', () => {
  const cfg: Cfg = { id: 'router', name: 'Router', runtimes: { pi: {
    baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat',
    models: [{ id: 'router-model' }, { id: 'other-model', route: {
      baseUrl: 'https://example.invalid/v1', wireProtocol: 'openai-chat',
    } }],
  } } };
  const result = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key');
  expect(result.providers[0].headers).toBeUndefined();
  expect(result.providers[0].models[0].headers).toMatchObject({
    'HTTP-Referer': 'https://cindy.app', 'X-OpenRouter-Title': 'Cindy',
  });
  expect(result.providers[0].models[1].headers).toBeUndefined();
  cfg.runtimes.pi!.headers = { 'http-referer': 'https://custom.example', 'x-title': 'Custom app' };
  const custom = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key');
  const headers = custom.providers[0].models[0].headers!;
  expect(headers['X-OpenRouter-Title']).toBeUndefined();
  expect(custom.env[headers['x-title'].slice(1)]).toBe('Custom app');
});

it('never projects retired independent Claude accounts into Pi', () => {
  const original = BUNDLED_CATALOG.providers.find(provider => provider.id === 'anthropic')!;
  const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers,
    { ...original, id: 'anthropic-second', source: 'user', auth: { method: 'oauth', native: 'claude' } },
  ] };
  const result = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:18765');
  expect(result.providers.some(provider => provider.sourceProviderId === 'anthropic-second')).toBe(false);
  expect(result.providers.some(provider => provider.sourceProviderId === 'anthropic')).toBe(false);
});

it.each([
  ['xai', 'xai', 'openai-responses'],
] as const)('keeps independent %s native Pi routes bound to their account', (brand, native, api) => {
  const original = BUNDLED_CATALOG.providers.find(provider => provider.id === brand)!;
  const id = `${brand}-second`;
  const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers,
    { ...original, id, source: 'user', auth: { method: 'oauth', native } },
  ] };
  const result = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:18765');
  const account = result.providers.find(provider => provider.sourceProviderId === id)!;
  expect(account.id).not.toBe(brand);
  expect(account.inheritModels).toBe(false);
  expect(account.api).toBe(api);
  expect(account.headers).toMatchObject({ 'x-cindy-pi-provider-id': id });
  expect(account.models.length).toBeGreaterThan(0);
});

it('forwards remote Grok through the selected account without exporting its token', async () => {
  const original = BUNDLED_CATALOG.providers.find(provider => provider.id === 'xai')!;
  setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers,
    { ...original, id: 'xai-second', source: 'user', auth: { method: 'oauth', native: 'xai' } },
  ] });
  try {
    const result = await buildXaiPiNativeProvider(undefined, false, true, 'xai-second');
    expect(result.providers[0]).toMatchObject({
      sourceProviderId: 'xai-second',
      headers: { 'x-cindy-pi-provider-id': 'xai-second' },
      hostProxyForward: { remotePort: PI_XAI_COMPAT_FORWARD_PORT },
    });
    expect(result.providers[0]?.id).not.toBe('xai');
    expect(Object.values(result.env)).toEqual(['cindy-pi-provider-auth-placeholder']);
  } finally { setActiveCatalog(BUNDLED_CATALOG); }
});

it('materializes a separate native ChatGPT provider for each independent account', () => {
  const original = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'openai')!;
  const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers,
    { ...original, id: 'openai-second', name: 'Second account', source: 'user', auth: { method: 'oauth', native: 'codex' } },
  ] };
  const result = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:18765');
  const account = result.providers.find((provider) => provider.sourceProviderId === 'openai-second')!;
  const builtin = result.providers.find((provider) => provider.sourceProviderId === 'openai')!;
  expect(account.id).not.toBe(builtin.id);
  expect(account.inheritModels).toBe(false);
  expect(account.api).toBe('openai-codex-responses');
  expect(account.headers).toMatchObject({ 'x-cindy-pi-provider-id': 'openai-second' });
  expect(account.apiKeyEnvVar).not.toBe(builtin.apiKeyEnvVar);
  const placeholderAccount = (envKey: string) => JSON.parse(Buffer.from(result.env[envKey]!.split('.')[1], 'base64url').toString())['https://api.openai.com/auth'].chatgpt_account_id;
  expect(placeholderAccount(account.apiKeyEnvVar!)).not.toBe(placeholderAccount(builtin.apiKeyEnvVar!));
  expect(account.models.length).toBeGreaterThan(0);
  expect(account.models.every((model) => model.api === 'openai-codex-responses')).toBe(true);
  expect(account.models.map((model) => model.id)).toEqual(builtin.models.map((model) => model.id));
});

describe('Pi subscription connection reader (#12298)', () => {
  const build = (options: {
    providers?: unknown[];
    grokLogin?: boolean;
    codexAuthenticated?: boolean;
    codexLogin?: boolean;
    poolConnected?: boolean;
    onReadFailure?: (providerId: string, error: unknown) => void;
  }) => {
    const hasGrokOAuthLogin = vi.fn(() => options.grokLogin ?? false);
    const codexAccountState = vi.fn(() => ({ authenticated: options.codexAuthenticated ?? false }));
    const hasCodexOAuthLoginReadOnly = vi.fn(() => options.codexLogin ?? false);
    const hasConnectedSubscriptionPool = vi.fn(() => options.poolConnected ?? false);
    const reader = createPiSubscriptionConnectionReader({
      getActiveCatalog: () => catalogOf(options.providers ?? []),
      hasGrokOAuthLogin,
      codexAccountState,
      hasCodexOAuthLoginReadOnly,
      hasConnectedSubscriptionPool,
      onReadFailure: options.onReadFailure,
    });
    return {
      reader,
      hasGrokOAuthLogin,
      codexAccountState,
      hasCodexOAuthLoginReadOnly,
      hasConnectedSubscriptionPool,
    };
  };

  it('reports the ChatGPT subscription as connected through either credential path', () => {
    const viaLogin = build({ codexLogin: true });
    expect(viaLogin.reader('openai')).toBe(true);
    expect(viaLogin.hasConnectedSubscriptionPool).not.toHaveBeenCalled();

    const viaPool = build({ poolConnected: true });
    expect(viaPool.reader('openai')).toBe(true);
    expect(viaPool.hasConnectedSubscriptionPool)
      .toHaveBeenCalledWith('openai', { includeBoundAccounts: true });
  });

  it('reports the ChatGPT subscription as disconnected when neither path has a credential', () => {
    const { reader } = build({});
    expect(reader('openai')).toBe(false);
  });

  it('reads the xAI family from the Grok OAuth login state', () => {
    const connected = build({
      providers: [{ id: 'xai', auth: { method: 'oauth' } }],
      grokLogin: true,
    });
    expect(connected.reader('xai')).toBe(true);
    expect(connected.hasGrokOAuthLogin).toHaveBeenCalledWith('xai');

    const disconnected = build({
      providers: [{ id: 'xai', auth: { method: 'oauth' } }],
      grokLogin: false,
    });
    expect(disconnected.reader('xai')).toBe(false);
  });

  it('reads a created OpenAI subscription pool from hasConnectedSubscriptionPool', () => {
    const connected = build({
      providers: [{ id: 'openai-sub-12345678', auth: { method: 'oauth' }, subscriptionPool: 'openai' }],
      poolConnected: true,
    });
    expect(connected.reader('openai-sub-12345678')).toBe(true);
    expect(connected.hasConnectedSubscriptionPool)
      .toHaveBeenCalledWith('openai-sub-12345678', { includeBoundAccounts: true });

    const disconnected = build({
      providers: [{ id: 'openai-sub-12345678', auth: { method: 'oauth' }, subscriptionPool: 'openai' }],
      poolConnected: false,
    });
    expect(disconnected.reader('openai-sub-12345678')).toBe(false);

    const withoutPoolReader = createPiSubscriptionConnectionReader({
      getActiveCatalog: () => catalogOf([
        { id: 'openai-sub-12345678', auth: { method: 'oauth' }, subscriptionPool: 'openai' },
      ]),
      hasGrokOAuthLogin: () => false,
      codexAccountState: () => ({ authenticated: false }),
      hasCodexOAuthLoginReadOnly: () => true,
    });
    expect(withoutPoolReader('openai-sub-12345678')).toBe(false);
  });

  it('reads an independent Codex account from its own login state', () => {
    const { reader, codexAccountState } = build({
      providers: [{ id: 'openai-a', auth: { method: 'oauth', native: 'codex' } }],
      codexAuthenticated: true,
    });
    expect(reader('openai-a')).toBe(true);
    expect(codexAccountState).toHaveBeenCalledWith('openai-a');
  });

  it('reads the ChatGPT subscription without a pool to read', () => {
    const reader = createPiSubscriptionConnectionReader({
      getActiveCatalog: () => catalogOf([]),
      hasGrokOAuthLogin: () => false,
      codexAccountState: () => ({ authenticated: false }),
      hasCodexOAuthLoginReadOnly: () => true,
    });
    expect(reader('openai')).toBe(true);
  });

  it('keeps a source listed when the connection read fails', () => {
    const onReadFailure = vi.fn();
    const reader = createPiSubscriptionConnectionReader({
      getActiveCatalog: () => catalogOf([{ id: 'openai-a', auth: { method: 'oauth', native: 'codex' } }]),
      hasGrokOAuthLogin: () => false,
      codexAccountState: () => { throw new Error('secret store unavailable'); },
      hasCodexOAuthLoginReadOnly: () => false,
      hasConnectedSubscriptionPool: () => false,
      onReadFailure,
    });
    expect(reader('openai-a')).toBe(true);
    expect(onReadFailure).toHaveBeenCalledWith('openai-a', expect.any(Error));
    expect(reader('unknown-provider')).toBe(true);
  });
});

it.each(['google/gemini-3.8-flash', 'google/gemini-99-pro-preview'])(
  'uses the Global Gateway Responses route for %s in local and remote Pi',
  (id) => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXdGatewayModels([{ id, agents: ['pi'], perAgent: { pi: { wireProtocol: 'openai-responses' } } }]);
    expect(resolvePiCindyGatewayModelApi('xd', id)).toBe('openai-responses');
    expect(resolvePiCindyGatewayModelSpec('xd', id)).toEqual({ api: 'openai-responses' });
    expect(resolvePiCindyGatewayModelSpec('xd', id, { remote: true })).toEqual({ api: 'openai-responses' });
  },
);

const piRuntime = (over: Partial<NonNullable<Cfg['runtimes']['pi']>> = {}) => ({
  baseUrl: 'http://127.0.0.1:11434/v1',
  wireProtocol: 'openai-chat' as const,
  models: [{ id: 'qwen3:8b', name: 'Qwen3 8B' }],
  ...over,
});

const piBundledModel = (
  id: string,
  api: PiBundledModelInfo['api'],
  over: Partial<PiBundledModelInfo> = {},
): PiBundledModelInfo => ({
  id,
  api,
  name: id,
  reasoning: true,
  input: ['text'],
  contextWindow: 272_000,
  maxTokens: 128_000,
  ...over,
});

it('keeps Google API-key connections native when Global Gateway Gemini uses Responses', () => {
  const modelId = 'gemini-3.7-flash';
  setActiveCatalog(BUNDLED_CATALOG);
  setXdGatewayModels([{
    id: `google/${modelId}`, agents: ['pi'],
    perAgent: { pi: { wireProtocol: 'openai-responses' } },
  }]);
  const { providers } = buildPiNativeProvidersFromConfigs([{
    id: 'google-direct', name: 'Google direct', auth: { method: 'apiKey' },
    runtimes: { pi: piRuntime({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      wireProtocol: 'google-generative-ai',
      models: [{ id: modelId, name: 'Gemini' }],
    }) },
  }], () => 'test-google-key');
  expect(providers[0]).toMatchObject({
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  });
  expect(providers[0].models[0].id).toBe(modelId);
  expect(resolvePiCindyGatewayModelApi('xd', `google/${modelId}`)).toBe('openai-responses');
});

it.each(['absent', 'compatible', 'other-api'] as const)(
  'carries a restored account model into the subscription serializer (native entry: %s)',
  (nativeEntry) => {
    const id = 'gpt-future-account-fixture';
    const providerId = 'openai-restored';
    setActiveCatalog(BUNDLED_CATALOG);
    setCustomProviderConfigs([{
      id: providerId, name: 'Restored account', auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [{
        id, name: id, discoveredMetadata: {
          efforts: ['low', 'high', 'ultra'], defaultEffort: 'ultra',
          contextWindow: 272000, maxOutputTokens: 16000, supportsImageInput: false,
        },
      }] } },
    }]);
    try {
      const native = piBundledModel(id,
        nativeEntry === 'compatible' ? 'openai-codex-responses' : 'openai-completions', {
          thinkingLevelMap: { low: 'medium' }, compat: { supportsStrictTools: true },
        });
      const probe = new Map([['openai-codex', new Map(nativeEntry === 'absent' ? [] : [[id, native]])]]);
      const catalog = getActiveCatalog();
      expect(deriveAvailableModels(catalog, 'pi').some(model => model.id === `chatgpt/${id}`)).toBe(true);
      const result = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567', probe);
      const provider = result.providers.find(p => p.sourceProviderId === providerId)!;
      expect(provider).toMatchObject({
        id: `openai-codex-${providerId}`, api: 'openai-codex-responses', inheritModels: false,
        headers: { 'x-cindy-pi-provider-id': providerId },
      });
      const model = provider.models.find(m => m.id === `chatgpt/${id}`)!;
      expect(model).toMatchObject({
        wireId: id, api: 'openai-codex-responses', input: ['text'], maxTokens: 16000,
        thinkingLevelMap: { low: nativeEntry === 'compatible' ? 'medium' : 'low', high: 'high', max: null },
      });
      expect(model.thinkingLevelMap).not.toHaveProperty('ultra');
      expect(model.compat).toEqual(nativeEntry === 'compatible' ? native.compat : undefined);
      expect(result.providers.find(p => p.sourceProviderId === 'openai')?.models.some(m => m.wireId === id)).toBe(false);
    } finally {
      setCustomProviders([]);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  },
);

afterEach(() => {
  setActiveCatalog(BUNDLED_CATALOG);
  setDiscoveredCodexModels([]);
  setXdGatewayModels([]);
});

describe('ChatGPT image capability authority (#2674)', () => {
  it.each([true, false, undefined])('defaults new subscription models to images while preserving %s', (supportsImageInput) => {
    const catalog = structuredClone(BUNDLED_CATALOG);
    catalog.providers.find((provider) => provider.id === 'openai')!.models.pi = [{
      id: 'chatgpt/new-model-without-metadata', name: 'New model', contextWindow: 128_000,
      efforts: [], defaultEffort: null, supportsImageInput,
    }];
    const model = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567/', new Map())
      .providers.find((provider) => provider.id === 'openai-codex')?.models[0];
    expect(model?.input).toEqual(supportsImageInput === false ? ['text'] : ['text', 'image']);
  });

  it.each(['gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra'])(
    'keeps %s visual through the independent Pi catalog despite text-only Codex discovery',
    (id) => {
      setActiveCatalog(BUNDLED_CATALOG);
      setDiscoveredCodexModels([{
        id, name: id, contextWindow: 272_000, efforts: [], defaultEffort: null,
        supportsImageInput: false,
      }]);
      const catalog = getActiveCatalog();
      expect(deriveAvailableModels(catalog, 'pi').find((model) => model.id === `chatgpt/${id}`))
        .toMatchObject({ supportsImageInput: true });
      const native = piBundledModel(id, 'openai-codex-responses', { input: ['text', 'image'] });
      for (const probe of [undefined, new Map([['openai-codex', new Map([[id, native]])]])]) {
        const provider = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567/', probe)
          .providers.find((candidate) => candidate.id === 'openai-codex');
        expect(provider?.models.find((model) => model.id === `chatgpt/${id}`))
          .toMatchObject({ wireId: id, api: 'openai-codex-responses', input: ['text', 'image'] });
      }
    },
  );

  it.each([true, false, undefined])(
    'preserves explicit image capability %s with and without a native probe',
    (supportsImageInput) => {
      const catalog = structuredClone(BUNDLED_CATALOG);
      const id = 'gpt-5.6-sol';
      catalog.providers.find((provider) => provider.id === 'openai')!.models.pi = [{
        id: `chatgpt/${id}`, name: id, contextWindow: 272_000, efforts: [], defaultEffort: null,
        supportsImageInput,
      }];
      const native = piBundledModel(id, 'openai-codex-responses', { input: ['text', 'image'] });
      for (const probe of [undefined, new Map([['openai-codex', new Map([[id, native]])]])]) {
        const model = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567/', probe)
          .providers.find((provider) => provider.id === 'openai-codex')?.models[0];
        expect(model?.input).toEqual(supportsImageInput === false ? ['text'] : ['text', 'image']);
      }
    },
  );
});

describe('CindyAI DeepSeek reasoning replay (#7296)', () => {
  it.each([
    'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-flash',
    'deepseek/deepseek-v4-pro',
    'deepseek/deepseek-v4-flash-vision-exp',
    'deepseek/deepseek-v4-flash',
  ])('supplies replay compatibility for %s locally and remotely', (id) => {
    setXdGatewayModels([{ id, agents: ['pi'], perAgent: { pi: { wireProtocol: 'openai-completions' } } }]);
    for (const remote of [false, true]) {
      expect(resolvePiCindyGatewayModelSpec('xd', id, { remote })).toMatchObject({
        api: 'openai-completions',
        compat: {
          requiresReasoningContentOnAssistantMessages: true,
          sendSessionAffinityHeaders: true,
          thinkingFormat: 'deepseek',
          supportsDeveloperRole: false,
          maxTokensField: 'max_tokens',
        },
      });
    }
  });

  it.each([undefined, false, true])('fills only an undeclared replay flag (%s)', (replay) => {
    const id = 'deepseek/deepseek-v4.1-flash';
    const compat = {
      supportsDeveloperRole: false,
      ...(replay === undefined ? {} : { requiresReasoningContentOnAssistantMessages: replay }),
    };
    const profile = { api: 'openai-completions' as const, compat, thinkingLevelMap: { high: 'high' } };
    const probe = vi.spyOn(gatewayModelCatalog, 'resolveBundledPiGatewayModelProfile').mockReturnValue(profile);
    try {
      setXdGatewayModels([{ id, agents: ['pi'] }]);
      expect(resolvePiCindyGatewayModelSpec('xd', id, { remote: true })).toEqual({
        ...profile,
        compat: {
          ...compat,
          requiresReasoningContentOnAssistantMessages: replay ?? true,
          sendSessionAffinityHeaders: true,
        },
      });
      expect(compat).not.toHaveProperty('sendSessionAffinityHeaders');
      expect(compat.requiresReasoningContentOnAssistantMessages).toBe(replay);
    } finally { probe.mockRestore(); }
  });

  it.each(['openai-responses', 'anthropic-messages'] as const)(
    'does not add Chat replay metadata to %s', (api) => {
      const id = 'deepseek/deepseek-v4.1-flash';
      setActiveCatalog({
        ...BUNDLED_CATALOG,
        modelRegistry: {
          schemaVersion: 3, updatedAt: '2026-10-26T00:00:00.000Z',
          models: [{ id: 'xd/deepseek-fixture', name: 'DeepSeek fixture', nativeApi: api,
            routes: [{ providerId: 'xd', modelId: id, agents: ['codex'] }] }],
        },
      });
      setXdGatewayModels([{ id, agents: ['pi'] }]);
      const spec = resolvePiCindyGatewayModelSpec('xd', id, { remote: true });
      expect(spec?.api).toBe(api);
      expect(spec?.compat ?? {}).not.toHaveProperty('requiresReasoningContentOnAssistantMessages');
    },
  );

  it.each(['other/deepseek-v4.1-flash', 'deepseek/future-model', 'deepseek-flash'])(
    'does not infer replay compatibility from the name %s', (id) => {
      setXdGatewayModels([{ id, agents: ['pi'], perAgent: { pi: { wireProtocol: 'openai-completions' } } }]);
      const spec = resolvePiCindyGatewayModelSpec('xd', id, { remote: true });
      expect(spec?.api).toBe('openai-completions');
      expect(spec?.compat ?? {}).not.toHaveProperty('requiresReasoningContentOnAssistantMessages');
    },
  );

  it('does not make an unavailable Gateway model selectable', () => {
    expect(resolvePiCindyGatewayModelSpec('xd', 'deepseek/deepseek-v4.1-flash')).toBeUndefined();
  });
});

describe('resolvePiCindyGatewayModelApi', () => {
  it('keeps a Registry-linked Cindy Server protocol above local and Gateway metadata', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    catalog.presets = [
      ...(catalog.presets ?? []),
      {
        id: 'server-moonshot-test',
        name: 'Server Moonshot Test',
        runtimes: {
          pi: {
            baseUrl: 'https://server.example/anthropic',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
          },
        },
      },
    ];
    catalog.modelRegistry = {
      schemaVersion: 3,
      updatedAt: '2026-08-29T00:00:00.000Z',
      models: [
        {
          id: 'canonical/kimi-k3',
          nativeApi: 'anthropic-messages',
          name: 'Kimi K3',
          routes: [
            { providerId: 'xd', modelId: 'moonshot/kimi-k3', agents: ['claude-code', 'codex'] },
            {
              providerId: 'server-moonshot-test',
              modelId: 'kimi-k3',
              agents: ['claude-code', 'codex'],
            },
          ],
        },
      ],
    };
    setActiveCatalog(catalog, { authorityCatalog: catalog });
    setXdGatewayModels([
      {
        id: 'moonshot/kimi-k3',
        agents: ['pi'],
        perAgent: { pi: { wireProtocol: 'openai-responses' } },
      },
    ]);

    expect(resolvePiCindyGatewayModelApi('xd', 'moonshot/kimi-k3')).toBe(
      'anthropic-messages',
    );
    expect(resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3')).toEqual({
      api: 'anthropic-messages',
      compat: { sendSessionAffinityHeaders: true },
    });
  });

  it.each([false, true])('enables Gateway session affinity without losing model compat (remote=%s)', (remote) => {
    setXdGatewayModels([
      { id: 'claude-opus-5', agents: ['pi'] },
      { id: 'moonshot/kimi-k3', agents: ['pi'] },
      { id: 'gpt-5.6-sol', agents: ['pi'] },
      { id: 'google/gemini-3.7-flash', agents: ['pi'] },
    ]);
    expect(resolvePiCindyGatewayModelSpec('xd', 'claude-opus-5', { remote })).toMatchObject({
      api: 'anthropic-messages',
      compat: { sendSessionAffinityHeaders: true, forceAdaptiveThinking: true },
    });
    const chat = resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3', { remote });
    expect(chat).toMatchObject({
      api: 'openai-completions',
      compat: { sendSessionAffinityHeaders: true, maxTokensField: 'max_tokens', thinkingFormat: 'openai' },
    });
    chat!.compat!.sendSessionAffinityHeaders = false;
    expect(resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3', { remote })?.compat)
      .toHaveProperty('sendSessionAffinityHeaders', true);
    for (const id of ['gpt-5.6-sol', 'google/gemini-3.7-flash']) {
      const spec = resolvePiCindyGatewayModelSpec('xd', id, { remote });
      expect(spec).toBeDefined();
      expect(spec?.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
    }
  });

  it('uses the exact local Pi API regardless of Gateway hints or selected BYOM provider', () => {
    setXdGatewayModels([
      {
        id: 'claude-opus-5',
        agents: ['pi'],
        perAgent: { pi: { wireProtocol: 'openai-responses' } },
      },
      {
        id: 'gpt-5.6-sol',
        agents: ['pi'],
        perAgent: { pi: { wireProtocol: 'anthropic-messages' } },
      },
    ]);

    expect(resolvePiCindyGatewayModelApi('third-party-byom', 'claude-opus-5')).toBe(
      'anthropic-messages',
    );
    expect(resolvePiCindyGatewayModelApi('third-party-byom', 'gpt-5.6-sol')).toBe(
      'openai-responses',
    );
  });

  it('uses static client config, but never Desktop-probed metadata, for a remote Pi executable', () => {
    setXdGatewayModels([
      {
        id: 'moonshot/kimi-k3',
        agents: ['pi'],
        perAgent: { pi: { wireProtocol: 'openai-responses' } },
      },
    ]);

    expect(resolvePiCindyGatewayModelApi('xd', 'moonshot/kimi-k3', { remote: true })).toBe(
      'openai-completions',
    );
    expect(resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3', { remote: true })).toMatchObject({
      api: 'openai-completions',
      compat: {
        maxTokensField: 'max_tokens',
        thinkingFormat: 'openai',
        requiresReasoningContentOnAssistantMessages: true,
        deferredToolsMode: 'kimi',
      },
    });
  });

  it('keeps local Kimi Completions authoritative over the Gateway hint', () => {
    setXdGatewayModels([
      {
        id: 'moonshot/kimi-k3',
        agents: ['claude-code', 'codex', 'pi'],
        perAgent: { pi: { wireProtocol: 'openai-responses' } },
      },
    ]);

    expect(resolvePiCindyGatewayModelApi('xd', 'moonshot/kimi-k3')).toBe(
      'openai-completions',
    );
    expect(resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3')).toMatchObject({
      api: 'openai-completions',
      compat: {
        maxTokensField: 'max_tokens',
        thinkingFormat: 'openai',
        requiresReasoningContentOnAssistantMessages: true,
        deferredToolsMode: 'kimi',
      },
    });
  });

  it.each([undefined, 'openai-completions'] as const)(
    'uses local Kimi compat when the Gateway hint is %s',
    (wireProtocol) => {
      setXdGatewayModels([
        {
          id: 'moonshot/kimi-k3',
          agents: ['claude-code', 'codex', 'pi'],
          ...(wireProtocol ? { perAgent: { pi: { wireProtocol } } } : {}),
        },
      ]);

      expect(resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3')).toMatchObject({
        api: 'openai-completions',
        compat: {
          maxTokensField: 'max_tokens',
          thinkingFormat: 'openai',
          requiresReasoningContentOnAssistantMessages: true,
          deferredToolsMode: 'kimi',
        },
      });
    },
  );
});

describe('buildPiNativeProvidersFromConfigs', () => {
  it('adds session affinity compat only for confirmed Magpie Chat and Messages routes', () => {
    const magpieSource = { kind: 'magpie' as const, providerId: 'magpie-fixture', label: 'Magpie' };
    const configs: Cfg[] = [
      {
        id: 'magpie-chat', name: 'Magpie Chat', auth: { method: 'apiKey' as const },
        runtimes: { pi: piRuntime({
          baseUrl: 'http://127.0.0.1:3425/v1', wireProtocol: 'openai-chat',
          models: [{ id: 'magpie-chat-model', name: 'Magpie Chat Model' }],
        }) },
      },
      {
        id: 'magpie-messages', name: 'Magpie Messages', auth: { method: 'apiKey' as const },
        runtimes: { pi: piRuntime({
          baseUrl: 'http://127.0.0.1:3425/v1', wireProtocol: 'anthropic-messages',
          models: [{ id: 'magpie-messages-model', name: 'Magpie Messages Model' }],
        }) },
      },
      {
        id: 'magpie-responses', name: 'Magpie Responses', auth: { method: 'apiKey' as const },
        runtimes: { pi: piRuntime({
          baseUrl: 'http://127.0.0.1:3425/v1', wireProtocol: 'openai-responses',
          models: [{ id: 'magpie-responses-model', name: 'Magpie Responses Model' }],
        }) },
      },
      {
        id: 'plain-relay', name: 'Plain Relay', auth: { method: 'apiKey' as const },
        runtimes: { pi: piRuntime({
          baseUrl: 'http://127.0.0.1:3425/v1', wireProtocol: 'openai-chat',
          models: [{ id: 'plain-relay-model', name: 'Plain Relay Model' }],
        }) },
      },
    ];
    const buildCatalogProvider = (config: Cfg) => buildUserProvider({
      id: config.id,
      name: config.name,
      auth: { method: 'apiKey' },
      runtimes: { pi: {
        baseUrl: config.runtimes.pi!.baseUrl,
        wireProtocol: config.runtimes.pi!.wireProtocol,
        models: config.runtimes.pi!.models.map(model => ({
          id: model.id,
          name: model.name ?? model.id,
          ...(config.id.startsWith('magpie-') ? { discoveredSource: magpieSource } : {}),
        })),
      } },
    });
    const catalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, ...configs.map(buildCatalogProvider)],
    };
    const { providers } = buildPiNativeProvidersFromConfigs(
      configs,
      () => 'fixture-key',
      undefined,
      new Map([['fixture', new Map([
        ['magpie-chat-model', piBundledModel('magpie-chat-model', 'openai-completions', {
          baseUrl: 'http://127.0.0.1:3425/v1',
          compat: { supportsDeveloperRole: false, thinkingFormat: 'openai' },
        })],
      ])]]),
      catalog,
    );

    expect(providers[0].models[0].compat).toEqual({
      supportsDeveloperRole: false,
      thinkingFormat: 'openai',
      sendSessionAffinityHeaders: true,
    });
    expect(providers[1].models[0].compat).toEqual({ sendSessionAffinityHeaders: true });
    expect(providers[2].models[0].compat).toBeUndefined();
    expect(providers[3].models[0].compat).toEqual({ supportsDeveloperRole: false });
  });

  it('gives a Messages model its own root when an OpenAI /v1 provider also serves Chat models', () => {
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'mixed-gateway', name: 'Mixed Gateway', auth: { method: 'none' },
      runtimes: { pi: piRuntime({
        baseUrl: 'http://127.0.0.1:8765/v1', wireProtocol: 'openai-chat',
        models: [
          { id: 'chat-model', name: 'Chat Model' },
          { id: 'messages-model', name: 'Messages Model', piApi: 'anthropic-messages' },
          { id: 'routed-messages', name: 'Routed Messages',
            api: 'anthropic-messages', piApi: 'anthropic-messages',
            route: { baseUrl: 'http://127.0.0.1:8765/custom-anthropic', wireProtocol: 'anthropic-messages' } },
        ],
      }) },
    }], () => null);

    expect(providers[0]).toMatchObject({ baseUrl: 'http://127.0.0.1:8765/v1', api: 'openai-completions' });
    expect(providers[0].models).toMatchObject([
      { id: 'chat-model' },
      { id: 'messages-model', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8765' },
      { id: 'routed-messages', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8765/custom-anthropic' },
    ]);
    expect(providers[0].models[0]).not.toHaveProperty('baseUrl');
  });

  it('preserves an old same-endpoint Messages route whose source cannot be identified', () => {
    const baseUrl = 'http://127.0.0.1:8765/v1';
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'ui-selected-gateway', name: 'UI Selected Gateway', auth: { method: 'none' },
      runtimes: { pi: piRuntime({
        baseUrl, wireProtocol: 'openai-chat',
        models: [
          { id: 'chat-model', name: 'Chat Model' },
          { id: 'messages-model', name: 'Messages Model',
            api: 'anthropic-messages', piApi: 'anthropic-messages',
            route: { baseUrl, wireProtocol: 'anthropic-messages' } },
        ],
      }) },
    }], () => null);

    expect(providers[0].baseUrl).toBe(baseUrl);
    expect(providers[0].models[0]).not.toHaveProperty('baseUrl');
    expect(providers[0].models[1]).toMatchObject({ api: 'anthropic-messages' });
    expect(providers[0].models[1]).not.toHaveProperty('baseUrl');
  });

  it('keeps a proxy prefix for Messages without an effective route and preserves matching saved routes', () => {
    const baseUrl = 'https://proxy.example/custom/v1';
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'custom-proxy', name: 'Custom Proxy', auth: { method: 'none' },
      runtimes: { pi: piRuntime({
        baseUrl, wireProtocol: 'openai-chat',
        models: [
          { id: 'messages-model', name: 'Messages Model', piApi: 'anthropic-messages' },
          { id: 'selected-messages', name: 'Selected Messages',
            api: 'anthropic-messages', piApi: 'anthropic-messages',
            route: { baseUrl, wireProtocol: 'anthropic-messages' } },
          { id: 'stale-api-route', name: 'Stale API Route',
            api: 'anthropic-messages', piApi: 'anthropic-messages',
            route: { baseUrl, wireProtocol: 'openai-responses' } },
          { id: 'stale-pi-api-route', name: 'Stale Pi API Route',
            piApi: 'anthropic-messages',
            route: { baseUrl, wireProtocol: 'openai-responses' } },
        ],
      }) },
    }], () => null);

    expect(providers[0].baseUrl).toBe(baseUrl);
    expect(providers[0].models[0]).toMatchObject({
      api: 'anthropic-messages', baseUrl: 'https://proxy.example/custom',
    });
    expect(providers[0].models[1]).toMatchObject({ api: 'anthropic-messages' });
    expect(providers[0].models[1]).not.toHaveProperty('baseUrl');
    for (const model of providers[0].models.slice(2)) {
      expect(model).toMatchObject({ api: 'anthropic-messages', baseUrl: 'https://proxy.example/custom' });
    }
  });

  it('removes inherited /v1 for route-free Anthropic models on Anthropic or Google runtimes', () => {
    const baseUrl = 'https://proxy.example/custom/v1';
    const { providers } = buildPiNativeProvidersFromConfigs([
      {
        id: 'anthropic-proxy', name: 'Anthropic Proxy', auth: { method: 'none' },
        runtimes: { pi: piRuntime({
          baseUrl, wireProtocol: 'anthropic-messages',
          models: [{ id: 'messages-model', name: 'Messages Model' }],
        }) },
      },
      {
        id: 'custom-path-proxy', name: 'Custom Path Proxy', auth: { method: 'none' },
        runtimes: { pi: piRuntime({
          baseUrl, wireProtocol: 'anthropic-messages', requestPath: '/custom/messages',
          models: [{ id: 'custom-path-model', name: 'Custom Path Model' }],
        }) },
      },
      {
        id: 'google-proxy', name: 'Google Proxy', auth: { method: 'none' },
        runtimes: { pi: piRuntime({
          baseUrl, wireProtocol: 'google-generative-ai',
          models: [{ id: 'messages-model', name: 'Messages Model', piApi: 'anthropic-messages' }],
        }) },
      },
    ], () => null);

    expect(providers[0]).toMatchObject({ baseUrl, api: 'anthropic-messages' });
    expect(providers[0].models[0]).toMatchObject({
      id: 'messages-model', baseUrl: 'https://proxy.example/custom',
    });
    expect(providers[1]).toMatchObject({ baseUrl, api: 'anthropic-messages' });
    expect(providers[1].models[0]).not.toHaveProperty('baseUrl');
    expect(providers[2]).toMatchObject({ baseUrl, api: 'google-generative-ai' });
    expect(providers[2].models[0]).toMatchObject({
      id: 'messages-model', api: 'anthropic-messages', baseUrl: 'https://proxy.example/custom',
    });
  });

  it('keeps an explicit model endpoint for a native SDK API', () => {
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'azure-routed', name: 'Azure Routed', auth: { method: 'none' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://primary.openai.azure.com/openai/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'azure-deployment', api: 'azure-openai-responses',
          route: { baseUrl: 'https://secondary.openai.azure.com/openai/v1', wireProtocol: 'openai-responses' } }],
      }) },
    }], () => null);

    expect(providers[0].models[0]).toMatchObject({
      id: 'azure-deployment', api: 'azure-openai-responses',
      baseUrl: 'https://secondary.openai.azure.com/openai/v1',
    });
  });

  it.each(['anthropic-messages', 'openai-completions', 'openai-responses'] as const)(
    'launches Kimi through the selected V6 %s interface', (api) => {
      const config = { id: 'kimi-v6', name: 'Kimi', runtimes: { pi: {
        catalogPresetId: 'moonshot-kimi-code', baseUrl: 'https://api.kimi.com/coding',
        wireProtocol: 'anthropic-messages' as const,
        models: [{ id: 'k3.1-pro', name: 'K3.1', interfaceId: `moonshot-kimi-code-${api}` }],
      } } };
      const provider = buildUserProvider(config);
      const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
      const result = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined, catalog);
      const projected = result.providers[0].models[0];
      expect(projected.api ?? result.providers[0].api).toBe(api);
      expect(projected.baseUrl ?? result.providers[0].baseUrl).toBe(api === 'anthropic-messages' ? 'https://api.kimi.com/coding' : 'https://api.kimi.com/coding/v1');
      expect(projected).toMatchObject({ wireId: 'k3.1-pro', contextWindow: 262144, maxTokens: 262144, input: ['text', 'image'] });
    },
  );

  it.each(['anthropic-messages', 'openai-completions', 'openai-responses'] as const)(
    'launches Kimi K3.2 Flash through the selected V6 %s interface with official efforts', (api) => {
      const config = { id: 'kimi-k32-v6', name: 'Kimi', runtimes: { pi: {
        catalogPresetId: 'moonshot-kimi-code', baseUrl: 'https://api.kimi.com/coding',
        wireProtocol: 'anthropic-messages' as const,
        models: [{ id: 'k3.2-flash', name: 'Kimi K3.2 Flash', interfaceId: `moonshot-kimi-code-${api}` }],
      } } };
      const provider = buildUserProvider(config);
      const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
      const result = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined, catalog);
      const projected = result.providers[0].models[0];
      expect(projected.api ?? result.providers[0].api).toBe(api);
      expect(projected.baseUrl ?? result.providers[0].baseUrl).toBe(api === 'anthropic-messages' ? 'https://api.kimi.com/coding' : 'https://api.kimi.com/coding/v1');
      expect(projected).toMatchObject({
        wireId: 'k3.2-flash',
        contextWindow: 1_048_576,
        maxTokens: 1_048_576,
        input: ['text', 'image'],
        reasoning: true,
        thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
      });
    },
  );

  it.each(['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])(
    'sends the Google Gemini API preset %s to the native /v1beta root', (id) => {
      const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-gemini-api')!;
      const config = { id: 'google-gemini-api', name: 'Google Gemini API', runtimes: {
        pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: [{ id, name: id }] },
      } };
      const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider(config, { presets: [preset] })] };
      const { providers } = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined, catalog);
      expect(providers[0].baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
      expect(providers[0].models[0]).toMatchObject({
        api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      });
    },
  );

  it('never rewrites a custom Gemini proxy endpoint', () => {
    const baseUrl = 'https://proxy.example/v1beta/openai';
    const { providers } = buildPiNativeProvidersFromConfigs([{ id: 'gemini-proxy', name: 'Proxy', runtimes: {
      pi: piRuntime({ baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'gemini-3.6-flash', name: 'Gemini', piApi: 'google-generative-ai' }] }),
    } }], () => 'fixture-key');
    expect(providers[0].models[0].baseUrl ?? providers[0].baseUrl).toBe(baseUrl);
  });

  it.each([
    { wireProtocol: 'openai-chat', api: 'openai-completions' },
    { wireProtocol: 'openai-responses', api: 'openai-responses' },
  ] as const)('projects Pi long cache retention compatibility onto $api models', ({ wireProtocol, api }) => {
    const config = { id: 'long-cache-fixture', name: 'Long cache fixture', runtimes: { pi: {
      baseUrl: 'https://cache.example/v1', wireProtocol,
      models: [{ id: 'cache-model', name: 'Cache model' }],
    } } };
    const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const { overrides, invalid } = sanitizeModelCatalogOverrides({ patches: {
      [`${config.id}:cache-model`]: { perAgent: { pi: { supportsLongCacheRetention: false } } },
    } });
    expect(invalid).toEqual([]);
    provider.models.pi = provider.models.pi!.map(model =>
      applyExistingModelLocalPatch(provider.id, 'pi', model, overrides));
    const nativeProvider = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
      { ...BUNDLED_CATALOG, providers: [provider] }).providers[0];
    const native = nativeProvider.models[0];
    expect(native.api ?? nativeProvider.api).toBe(api);
    expect(native.compat?.supportsLongCacheRetention).toBe(false);
  });

  it.each([
    { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', store: false },
    { baseUrl: 'https://generativelanguage.googleapis.com/v1/openai/', store: false },
    { baseUrl: 'https://proxy.example/v1beta/openai', store: undefined },
    { baseUrl: 'https://generativelanguage.googleapis.com.example/v1beta/openai', store: undefined },
    { baseUrl: 'https://generativelanguage.googleapis.com:8443/v1beta/openai', store: undefined },
    { baseUrl: 'https://generativelanguage.googleapis.com/custom/openai', store: undefined },
  ])('scopes Google Chat store compatibility to $baseUrl', ({ baseUrl, store }) => {
    const config = { id: 'google-discovered', name: 'Google', runtimes: { pi: {
      catalogPresetId: 'google-gemini-api', baseUrl, wireProtocol: 'openai-chat' as const,
      models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
    } } };
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider(config)] };
    const { providers } = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined, catalog);
    const provider = providers[0];
    const model = provider.models[0];
    expect(model.api ?? provider.api).toBe('openai-completions');
    expect(model.baseUrl ?? provider.baseUrl).toBe(baseUrl);
    expect(model.compat?.supportsStore).toBe(store);
  });

  it.each(['https://api.stepfun.com/v1', 'https://api.stepfun.com/step_plan/v1'])(
    'maps step-5 thinking levels to StepFun adaptive effort at %s',
    (baseUrl) => {
      const config = {
        id: 'stepfun',
        name: 'StepFun',
        runtimes: {
          pi: {
            baseUrl,
            wireProtocol: 'anthropic-messages' as const,
            models: [
              {
                id: 'step-5',
                name: 'Step 5',
                reasoning: true,
                reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as Array<
                  'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
                >,
              },
            ],
          },
        },
      };
      const { providers } = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key');
      expect(providers[0].models[0].compat?.forceAdaptiveThinking).toBe(true);
      expect(providers[0].models[0].thinkingLevelMap).toMatchObject({
        minimal: 'low',
        xhigh: 'xhigh',
        max: 'max',
      });
    },
  );

  it('keeps xhigh disabled when the configured StepFun efforts exclude it', () => {
    const config = {
      id: 'stepfun',
      name: 'StepFun',
      runtimes: {
        pi: {
          baseUrl: 'https://api.stepfun.com/step_plan/v1',
          wireProtocol: 'anthropic-messages' as const,
          models: [
            {
              id: 'step-5',
              name: 'Step 5',
              reasoning: true,
              reasoningEfforts: ['low', 'high'] as Array<'low' | 'high'>,
            },
          ],
        },
      },
    };
    const { providers } = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key');
    expect(providers[0].models[0].compat?.forceAdaptiveThinking).toBe(true);
    expect(providers[0].models[0].thinkingLevelMap).toMatchObject({
      minimal: null,
      xhigh: null,
      max: null,
    });
  });

  it.each([
    'https://proxy.example/v1',
    'https://api.stepfun.com.example/v1',
    'https://api.stepfun.com:8443/v1',
    'https://api.stepfun.com/custom/v1',
  ])('does not infer StepFun adaptive thinking from %s', (baseUrl) => {
    const config = {
      id: 'stepfun-proxy',
      name: 'StepFun proxy',
      runtimes: {
        pi: {
          baseUrl,
          wireProtocol: 'anthropic-messages' as const,
          models: [
            {
              id: 'step-5',
              name: 'Step 5',
              reasoning: true,
              reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] as Array<
                'low' | 'medium' | 'high' | 'xhigh' | 'max'
              >,
            },
          ],
        },
      },
    };
    const { providers } = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key');
    expect(providers[0].models[0].compat?.forceAdaptiveThinking).toBeUndefined();
    expect(providers[0].models[0].thinkingLevelMap?.xhigh).toBe('xhigh');
  });

  it('does not apply StepFun adaptive thinking to other models or wire protocols', () => {
    const models = [
      {
        id: 'step-3.5-flash',
        reasoning: true,
        reasoningEfforts: ['low', 'high', 'max'] as Array<'low' | 'high' | 'max'>,
      },
      {
        id: 'step-5-openai',
        reasoning: true,
        piApi: 'openai-completions' as const,
        reasoningEfforts: ['low', 'high', 'max'] as Array<'low' | 'high' | 'max'>,
      },
      {
        id: 'step-5-custom-path',
        reasoning: true,
        route: {
          baseUrl: 'https://api.stepfun.com/step_plan/v1',
          wireProtocol: 'anthropic-messages' as const,
          requestPath: '/custom/messages',
        },
      },
    ];
    const config = {
      id: 'stepfun',
      name: 'StepFun',
      runtimes: {
        pi: {
          baseUrl: 'https://api.stepfun.com/step_plan/v1',
          wireProtocol: 'anthropic-messages' as const,
          models,
        },
      },
    };
    const { providers } = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key');
    for (const model of providers[0].models) {
      expect(model.compat?.forceAdaptiveThinking).toBeUndefined();
    }
  });

  it('uses the final model endpoint for Google Chat compat and preserves explicit APIs and other compat', () => {
    const official = 'https://generativelanguage.googleapis.com/v1beta/openai';
    const proxy = 'https://proxy.example/v1';
    const models = [
      { id: 'explicit-chat', piApi: 'openai-completions' as const },
      { id: 'proxy-chat', route: { baseUrl: proxy, wireProtocol: 'openai-chat' as const } },
      { id: 'native-google', piApi: 'google-generative-ai' as const },
      { id: 'custom-path', route: { baseUrl: official, wireProtocol: 'openai-chat' as const, requestPath: '/custom/chat' } },
      { id: 'bundled-chat' },
      { id: 'stale-api-route', api: 'openai-completions' as const,
        route: { baseUrl: proxy, wireProtocol: 'anthropic-messages' as const, requestPath: '/custom/messages' } },
      { id: 'stale-pi-api-route', piApi: 'openai-completions' as const,
        route: { baseUrl: proxy, wireProtocol: 'anthropic-messages' as const, requestPath: '/custom/messages' } },
    ];
    const bundled = new Map([['fixture', new Map([['bundled-chat', {
      id: 'bundled-chat', api: 'openai-completions' as const, baseUrl: official,
      name: 'Bundled', reasoning: true, input: ['text'] as Array<'text' | 'image'>,
      contextWindow: 128_000, maxTokens: 4096,
      compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
    }]])]]);
    const { providers } = buildPiNativeProvidersFromConfigs([
      { id: 'official', name: 'Official', runtimes: { pi: { baseUrl: official, wireProtocol: 'openai-chat', models } } },
      { id: 'proxy', name: 'Proxy', runtimes: { pi: { baseUrl: proxy, wireProtocol: 'openai-chat',
        models: [{ id: 'routed-google', route: { baseUrl: official, wireProtocol: 'openai-chat' } }] } } },
      { id: 'custom-runtime', name: 'Custom runtime', runtimes: { pi: { baseUrl: official,
        wireProtocol: 'openai-chat', requestPath: '/custom/chat', models: [{ id: 'custom-runtime-chat' }] } } },
    ], () => 'fixture-key', undefined, bundled);
    expect(providers[0].models[0]).toMatchObject({ api: 'openai-completions', compat: { supportsStore: false } });
    expect(providers[0].models[1]).toMatchObject({ baseUrl: proxy });
    expect(providers[0].models[1].compat?.supportsStore).toBeUndefined();
    expect(providers[0].models[2]).toMatchObject({ api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' });
    expect(providers[0].models[2].compat?.supportsStore).toBeUndefined();
    expect(providers[0].models[3].compat?.supportsStore).toBeUndefined();
    expect(providers[0].models[4].compat).toEqual({ supportsDeveloperRole: false, maxTokensField: 'max_tokens', supportsStore: false });
    expect(providers[1].models[0]).toMatchObject({ baseUrl: official, compat: { supportsStore: false } });
    for (const model of providers[0].models.slice(5)) {
      expect(model.api ?? providers[0].api).toBe('openai-completions');
      expect(model.baseUrl ?? providers[0].baseUrl).toBe(official);
      expect(model.compat?.supportsStore).toBe(false);
    }
    expect(providers[2].models[0].compat?.supportsStore).toBeUndefined();
  });

  it('strips inherited /v1 only for an Anthropic model without its own route (#7258)', () => {
    const baseUrl = 'http://127.0.0.1:8000/v1';
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'mixed-api',
      name: 'Mixed API',
      runtimes: {
        pi: piRuntime({
          baseUrl,
          wireProtocol: 'openai-chat',
          models: [
            {
              id: 'anthropic-api-override',
              api: 'anthropic-messages',
            },
            {
              id: 'anthropic-route-override',
              route: { baseUrl, wireProtocol: 'anthropic-messages' },
            },
            {
              id: 'anthropic-custom-route',
              route: { baseUrl: 'https://gateway.example/proxy/v1', wireProtocol: 'anthropic-messages' },
            },
            {
              id: 'anthropic-request-path',
              api: 'anthropic-messages',
              route: { baseUrl, wireProtocol: 'anthropic-messages', requestPath: '/custom/messages' },
            },
            { id: 'openai-model', name: 'OpenAI model' },
          ],
        }),
      },
    }], () => 'fixture-key');

    expect(providers[0]).toMatchObject({
      baseUrl,
      api: 'openai-completions',
      models: [
        { id: 'anthropic-api-override', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8000' },
        { id: 'anthropic-route-override', api: 'anthropic-messages' },
        { id: 'anthropic-custom-route', api: 'anthropic-messages', baseUrl: 'https://gateway.example/proxy/v1' },
        { id: 'anthropic-request-path', api: 'anthropic-messages' },
        { id: 'openai-model' },
      ],
    });
    expect(providers[0]?.models?.[1]).not.toHaveProperty('baseUrl');
    expect(providers[0]?.models?.[3]).not.toHaveProperty('baseUrl');
    expect(providers[0]?.models?.[4]).not.toHaveProperty('baseUrl');
  });

  const retiredNimModel = 'deepseek-ai/deepseek-v4.1-flash';

  it('keeps native metadata for saved NVIDIA connections to the retired model', () => {
    const baseUrl = 'https://integrate.api.nvidia.com/v1';
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'saved-nim', name: 'NVIDIA', runtimes: {
        pi: piRuntime({ baseUrl, models: [{ id: retiredNimModel, name: 'DeepSeek V4.1 Flash' }] }),
      },
    }], () => 'fixture-credential');
    expect(providers[0]?.models).toHaveLength(1);
    const model = providers[0].models[0];
    expect(model.api ?? providers[0].api).toBe('openai-completions');
    expect(model.baseUrl ?? providers[0].baseUrl).toBe(baseUrl);
    expect(model).toMatchObject({
      id: retiredNimModel, input: ['text', 'image'], headers: { 'NVCF-POLL-SECONDS': '3600' },
      contextWindow: 1_000_000, maxTokens: 384_000, reasoning: true,
    });
  });

  it('carries catalog-generated suppliers through the real Pi launch mapping', () => {
    const generatedIds = ['ant-ling', 'baseten', 'cerebras', 'fireworks', 'groq',
      'huggingface', 'nvidia', 'together', 'mistral', 'opencode', 'qwen-token-plan',
      'qwen-token-plan-individual', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp'];
    for (const id of generatedIds) {
      const preset = BUNDLED_CATALOG.presets!.find(p => p.id === id)!;
      expect(preset, id).toBeDefined();
      const runtime = preset.runtimes.pi!;
      const skips: string[] = [];
      const result = buildPiNativeProvidersFromConfigs([
        { id, name: preset.name, runtimes: { pi: runtime } },
      ], () => 'fixture-credential', (_id, reason) => skips.push(reason));
      expect(skips, id).toEqual([]);
      expect(result.providers, id).toHaveLength(1);
      const provider = result.providers[0];
      const rows = PROVIDER_MODEL_CATALOG.providers[id].filter(
        row => id !== 'nvidia' || row.id !== retiredNimModel,
      );
      const openCodeAdditions = id === 'opencode' ? [
        ['amazon-ergo-1.0', 'openai-completions', 'https://opencode.ai/inference/openai/v1'],
        ['gpt-6.3-astra', 'openai-responses', 'https://opencode.ai/inference/openai/v1'],
        ['deepseek-v4.1-flash-ultra-fast', 'openai-completions', 'https://opencode.ai/inference/openai/v1'],
        ['deepseek-v4.1-flash-fast', 'openai-completions', 'https://opencode.ai/inference/openai/v1'],
        ['tinsel-alpha-free', 'openai-responses', 'https://opencode.ai/inference/openai/v1'],
        ['muse-ember-1.1-free', 'openai-responses', 'https://opencode.ai/inference/openai/v1'],
        ['subq-savant-1.4-free', 'openai-responses', 'https://opencode.ai/inference/openai/v1'],
        ['gemini-helium', 'google-generative-ai', 'https://opencode.ai/inference/google/v1beta'],
        ['muse-ember-1.1', 'openai-responses', 'https://opencode.ai/inference/openai/v1'],
        ['glm-5.3-fast', 'openai-completions', 'https://opencode.ai/inference/openai/v1'],
        ['kimi-k3.1-pro-fast', 'openai-completions', 'https://opencode.ai/inference/openai/v1'],
      ] : [];
      expect(provider.models?.map(model => model.id), id).toEqual([
        ...openCodeAdditions.map(([modelId]) => modelId),
        ...rows.map(row => row.id),
      ]);
      for (const [modelId, api, baseUrl] of openCodeAdditions) {
        const model = provider.models!.find(candidate => candidate.id === modelId)!;
        expect(model.api ?? provider.api, modelId).toBe(api);
        expect(model.baseUrl ?? provider.baseUrl, modelId).toBe(baseUrl);
      }
      rows.forEach((row, index) => {
        const model = provider.models![index + openCodeAdditions.length];
        expect(model.api ?? provider.api, `${id}/${row.id}`).toBe(row.execution.pi.api);
        expect(model.baseUrl ?? provider.baseUrl).toBe(row.upstream);
        expect(model.contextWindow).toBe(row.contextWindow);
        expect(model.input?.includes('image') ?? false).toBe(row.supportsImageInput);
      });
    }
  });

  it.each([
    { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses' as const, expected: true },
    { baseUrl: 'https://private.example/v1', wireProtocol: 'openai-responses' as const, expected: true },
    { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-chat' as const, expected: false },
  ])('Astra adapter metadata follows exact identity and protocol, while prices stay route-scoped: $baseUrl $wireProtocol', ({ baseUrl, wireProtocol, expected }) => {
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'manual-openai', name: 'Manual OpenAI', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({ baseUrl, wireProtocol, models: [{ id: 'gpt-6-astra', name: 'Astra' }] }) },
    }], () => 'test-key');
    const model = providers[0]?.models[0];
    if (expected) {
      expect(model).toMatchObject({
        contextWindow: 1_050_000, maxTokens: 128_000, reasoning: true,
        input: ['text', 'image'], thinkingLevelMap: { off: 'low', max: 'max' },
      });
      if (baseUrl === 'https://api.openai.com/v1') {
        expect(model?.cost).toEqual({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 });
      } else {
        expect(model?.cost).toBeUndefined();
      }
      expect(model?.baseUrl).toBeUndefined();
    } else {
      expect(model?.thinkingLevelMap).toBeUndefined();
      expect(model?.contextWindow).toBeUndefined();
    }
  });

  it('adds missing Astra subscription metadata and preserves native transport compatibility', () => {
    const catalog = structuredClone(BUNDLED_CATALOG);
    const build = (native?: PiBundledModelInfo) => buildPiSubscriptionNativeProviders(
      catalog, 'http://127.0.0.1:4567/',
      new Map([['openai-codex', new Map(native ? [['gpt-6-astra', native]] : [])]]),
    ).providers.find((provider) => provider.id === 'openai-codex')?.models.find((model) => model.wireId === 'gpt-6-astra');
    expect(build()).toMatchObject({
      id: 'chatgpt/gpt-6-astra', api: 'openai-codex-responses', catalogAddition: true,
      contextWindow: 272_000, input: ['text', 'image'], thinkingLevelMap: { max: 'max' },
    });
    expect(build()?.baseUrl).toBeUndefined();
    const native = piBundledModel('gpt-6-astra', 'openai-codex-responses', { compat: { supportsStore: false } });
    expect(build(native)).toMatchObject({ api: 'openai-codex-responses', compat: { supportsStore: false } });
    expect(build(native)?.catalogAddition).toBeUndefined();
  });

  it('keeps a legacy custom xai endpoint separate from the official SuperGrok provider', () => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'xai',
          name: 'Private xAI-compatible endpoint',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://private-xai.example/v1',
              models: [{ id: 'private-grok', name: 'Private Grok' }],
            }),
          },
        },
      ],
      (providerId) => (providerId === 'xai' ? 'legacy-custom-key' : null),
    );
    expect(providers).toEqual([
      expect.objectContaining({
        id: 'custom:xai',
        baseUrl: 'https://private-xai.example/v1',
        models: [expect.objectContaining({ id: 'private-grok' })],
      }),
    ]);
    expect(Object.values(env)).toContain('legacy-custom-key');
  });

  it('reuses exact Pi official metadata and preserves unmatched configured models', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'deepseek-local',
          name: 'DeepSeek Local',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://api.deepseek.com',
              piCatalogProviderId: 'deepseek',
              models: [
                { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
                { id: 'models-url-only', name: 'Models URL Only', contextWindow: 64_000 },
              ],
            }),
          },
        },
      ],
      () => 'secret',
    );
    expect(providers[0]).toMatchObject({
      id: 'deepseek-local',
      baseUrl: 'https://api.deepseek.com',
      api: 'openai-completions',
    });
    expect(providers[0]?.models[0]).toMatchObject({
      id: 'deepseek-v4-pro',
      contextWindow: 1_000_000,
      maxTokens: 384_000,
      reasoning: true,
      thinkingLevelMap: { low: null, high: 'high', max: 'max' },
    });
    expect(providers[0]?.models[1]).toEqual({
      id: 'models-url-only',
      name: 'Models URL Only',
      contextWindow: 64_000,
      compat: { supportsDeveloperRole: false },
    });
  });

  it('同源本地 Pi 元数据补齐能力，但不覆盖下发文件的上下文', () => {
    const bundled = new Map([
      [
        'bundled-provider',
        new Map([
          [
            'server-model',
            piBundledModel('server-model', 'openai-completions', {
              baseUrl: 'https://api.example/v1',
              contextWindow: 272_000,
              maxTokens: 128_000,
              input: ['text', 'image'],
            }),
          ],
        ]),
      ],
    ]);
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'server-models',
          name: 'Server Models',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://api.example/v1',
              wireProtocol: 'openai-chat',
              models: [{ id: 'server-model', name: 'Server Model', contextWindow: 64_000 }],
            }),
          },
        },
      ],
      () => null,
      undefined,
      bundled,
    );

    expect(providers[0]?.models[0]).toMatchObject({
      id: 'server-model',
      contextWindow: 64_000,
      maxTokens: 128_000,
      input: ['text', 'image'],
      reasoning: true,
    });
  });

  it('同 origin 的 bundled 元数据不能把用户代理路径改回原生路径', () => {
    const bundled = new Map([
      [
        'bundled-provider',
        new Map([
          [
            'server-model',
            piBundledModel('server-model', 'openai-completions', {
              baseUrl: 'https://api.example/native/v1',
              contextWindow: 272_000,
              maxTokens: 128_000,
            }),
          ],
        ]),
      ],
    ]);
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'proxied-models',
          name: 'Proxied Models',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://api.example/user-proxy/v1',
              wireProtocol: 'openai-chat',
              models: [{ id: 'server-model', name: 'Server Model' }],
            }),
          },
        },
      ],
      () => null,
      undefined,
      bundled,
    );

    expect(providers[0]).toMatchObject({
      baseUrl: 'https://api.example/user-proxy/v1',
      api: 'openai-completions',
    });
    expect(providers[0]?.models[0]).toMatchObject({
      id: 'server-model',
      contextWindow: 272_000,
      maxTokens: 128_000,
    });
    expect(providers[0]?.models[0]).not.toHaveProperty('baseUrl');
  });

  it('下发协议与本地 Pi 元数据冲突时不借用本地能力', () => {
    const bundled = new Map([
      [
        'bundled-provider',
        new Map([['server-model', piBundledModel('server-model', 'anthropic-messages')]]),
      ],
    ]);
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'server-models',
          name: 'Server Models',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              wireProtocol: 'openai-responses',
              models: [{ id: 'server-model', name: 'Server Model' }],
            }),
          },
        },
      ],
      () => null,
      undefined,
      bundled,
    );

    expect(providers[0]?.models[0]).toMatchObject({ id: 'server-model', name: 'Server Model' });
    expect(providers[0]?.models[0]).not.toHaveProperty('reasoning');
    expect(providers[0]?.models[0]).not.toHaveProperty('input');
  });

  it('defaults unknown custom Chat Completions models to system role (#3832)', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'volcengine',
          name: 'Volcengine Ark',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
              wireProtocol: 'openai-chat',
              models: [{ id: 'doubao-seed-2-0', name: 'Doubao Seed 2.0' }],
            }),
          },
        },
      ],
      () => 'ark-key',
    );
    expect(providers[0]?.models[0]).toMatchObject({
      id: 'doubao-seed-2-0',
      compat: { supportsDeveloperRole: false },
    });
  });

  it('does not inject the system-role fallback for non-Chat protocols (#3832)', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'custom-anthropic',
          name: 'Custom Anthropic Compatible',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://compat.example/v1',
              wireProtocol: 'anthropic-messages',
              models: [{ id: 'compat-model' }],
            }),
          },
        },
        {
          id: 'custom-responses',
          name: 'Custom Responses Compatible',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://responses.example/v1',
              wireProtocol: 'openai-responses',
              models: [{ id: 'responses-model' }],
            }),
          },
        },
      ],
      () => 'key',
    );
    for (const provider of providers) {
      for (const model of provider.models) {
        expect(model).not.toHaveProperty('compat');
      }
    }
  });

  it('does not apply official per-model routing after the user changes endpoint or protocol', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'deepseek-proxy',
          name: 'DeepSeek Proxy',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://proxy.example/anthropic',
              wireProtocol: 'anthropic-messages',
              piCatalogProviderId: 'deepseek',
              models: [{ id: 'deepseek-v4-pro', name: 'Proxy DeepSeek', contextWindow: 64_000 }],
            }),
          },
        },
      ],
      () => null,
    );
    expect(providers[0]).toMatchObject({
      baseUrl: 'https://proxy.example/anthropic',
      api: 'anthropic-messages',
      models: [{ id: 'deepseek-v4-pro', name: 'Proxy DeepSeek', contextWindow: 64_000 }],
    });
    expect(providers[0]?.models[0]).not.toHaveProperty('thinkingLevelMap');
  });

  it('preserves per-model headers from the official Pi catalog', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'kimi-coding-local',
          name: 'Kimi Coding Local',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://api.kimi.com/coding',
              wireProtocol: 'anthropic-messages',
              piCatalogProviderId: 'kimi-coding',
              models: [{ id: 'k3', name: 'Kimi K3' }],
            }),
          },
        },
      ],
      () => 'secret',
    );
    expect(providers[0]?.models[0]).toMatchObject({
      id: 'k3',
      compat: expect.objectContaining({ forceAdaptiveThinking: true }),
    });
    expect(providers[0]?.models[0]).not.toHaveProperty('headers');
  });

  it('preserves explicit overrides for an exact official model after the catalog marker is cleared', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'deepseek-customized',
          name: 'DeepSeek Customized',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://api.deepseek.com',
              wireProtocol: 'openai-chat',
              models: [
                {
                  id: 'deepseek-v4-flash',
                  name: 'My DeepSeek Flash',
                  contextWindow: 64_000,
                  supportsImageInput: true,
                  reasoning: true,
                  reasoningEfforts: ['low'],
                },
              ],
            }),
          },
        },
      ],
      () => 'secret',
    );
    expect(providers[0]?.models[0]).toEqual({
      id: 'deepseek-v4-flash',
      name: 'My DeepSeek Flash',
      contextWindow: 64_000,
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevelMap: {
        minimal: null,
        low: 'low',
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
      maxTokens: 384000,
      cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
      compat: {
        supportsDeveloperRole: false, supportsStore: false,
        maxTokensField: 'max_tokens', thinkingFormat: 'deepseek',
        requiresReasoningContentOnAssistantMessages: true,
      },
    });
  });

  it('maps historical xAI namespaced ids to Pi official bare ids', () => {
    expect(piNativeModelId('xai', 'xai/grok-4.6')).toBe('grok-4.6');
    expect(piNativeModelId('xai', 'grok-4.6')).toBe('grok-4.6');
    expect(piNativeModelId('deepseek', 'xai/grok-4.6')).toBe('xai/grok-4.6');
  });

  it('builds Grok 4.6 from the Pi official xAI catalog without losing protocol metadata', async () => {
    const { providers, env } = await buildXaiPiNativeProvider('xai/grok-4.6');
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({
      id: 'xai',
      baseUrl: 'http://127.0.0.1:18765/v1',
      api: 'openai-responses',
      apiKeyEnvVar: 'CINDY_PI_XAI_PROXY_API_KEY',
      headers: {
        'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
        'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
        'x-cindy-pi-provider-id': 'xai',
      },
      modelIdAliases: { 'grok-4.6': 'xai/grok-4.6' },
    });
    expect(providers[0]?.models.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      wireId: 'grok-4.6',
      api: 'openai-responses',
      contextWindow: 500_000,
      maxTokens: 500_000,
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevelMap: {
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
      },
      compat: {
        supportsReasoningEffort: true,
      },
    });
    expect(env).toEqual({
      CINDY_PI_XAI_PROXY_API_KEY: 'cindy-pi-provider-auth-placeholder',
    });
  });

  it('projects remote xAI through an exact SSH reverse-forward to the Desktop compat proxy', async () => {
    const { providers } = await buildXaiPiNativeProvider('grok-4.6', false, true);
    expect(providers[0]).toMatchObject({
      id: 'xai',
      baseUrl: `http://127.0.0.1:${PI_XAI_COMPAT_FORWARD_PORT}/v1`,
      api: 'openai-responses',
      headers: {
        'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
        'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
        'x-cindy-pi-provider-id': 'xai',
      },
      hostProxyForward: {
        localUrl: 'http://127.0.0.1:18765',
        remotePort: PI_XAI_COMPAT_FORWARD_PORT,
      },
    });
    expect(providers[0]?.models.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      wireId: 'grok-4.6',
      api: 'openai-responses',
    });
  });

  it('adds a private conservative xAI descriptor only when resuming a historical namespaced id', async () => {
    await expect(buildXaiPiNativeProvider('xai/grok-retired')).rejects.toThrow(/does not contain/);
    const { providers } = await buildXaiPiNativeProvider('xai/grok-retired', true);
    expect(providers[0]?.models.find((model) => model.id === 'xai/grok-retired')).toEqual({
      id: 'xai/grok-retired',
      wireId: 'grok-retired',
      name: 'xai/grok-retired',
      api: 'openai-responses',
    });
    expect(providers[0]?.modelIdAliases?.['grok-retired']).toBe('xai/grok-retired');
  });

  it('reads exact provider/model IDs from PI list output', () => {
    const parsed = parsePiListModels(
      [
        'provider      model                context  max-out  thinking  images',
        'openai-codex  gpt-5.6-sol          272K     128K     yes       yes',
        'openai-codex  gpt-5.6-terra        272K     128K     yes       yes',
        '',
      ].join('\n'),
    );
    expect([...(parsed.get('openai-codex') ?? [])]).toEqual(['gpt-5.6-sol', 'gpt-5.6-terra']);
  });

  const bundledPiPath = path.join(process.cwd(), 'apps/pi-bin/darwin-arm64/pi');
  it('retries a transient null PI probe instead of caching it for the process lifetime', async () => {
    const binaryPath = path.join(process.cwd(), 'pi-temp-dir-probe-failure');
    const mkdtempSpy = vi
      .spyOn(fsp, 'mkdtemp')
      .mockRejectedValue(new Error('temporary directory unavailable'));

    try {
      await expect(readPiBundledModels(binaryPath)).resolves.toBeNull();
      await expect(readPiBundledModels(binaryPath)).resolves.toBeNull();
      expect(mkdtempSpy).toHaveBeenCalledTimes(2);
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it('parses google-ai-ultra google-interactions models without accepting unrelated providers', () => {
    expect(parsePiBundledGoogleAiUltraModel({
      id: 'gemini-helium',
      name: 'Gemini Helium',
      provider: 'google-ai-ultra',
      api: 'google-interactions',
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
      input: ['text', 'image'],
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    })).toEqual({
      id: 'gemini-helium',
      name: 'Gemini Helium',
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
      input: ['text', 'image'],
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    });
    expect(parsePiBundledGoogleAiUltraModel({
      id: 'gemini-helium',
      provider: 'google',
      api: 'google-generative-ai',
    })).toBeNull();
    expect(parsePiBundledGoogleAiUltraModel({
      id: 'gemini-helium',
      provider: 'google-ai-ultra',
      api: 'google-generative-ai',
    })).toBeNull();
  });

  it.skipIf(
    process.platform !== 'darwin' || process.arch !== 'arm64' || !existsSync(bundledPiPath),
  )('reads full APIs from the exact bundled PI binary without network access', async () => {
    const catalog = await readPiBundledModels(bundledPiPath);
    expect(catalog?.has('google-ai-ultra')).toBe(false);
    const ultraModels = await readPiGoogleAiUltraModels(bundledPiPath, { cachedOnly: true });
    expect(getCachedPiGoogleAiUltraModels(bundledPiPath)).toEqual(ultraModels);
    if (ultraModels?.length) {
      expect(ultraModels.some((model) => model.id === 'gemini-4-neon')).toBe(true);
    }
    expect(catalog?.get('openai-codex')?.get('gpt-5.6-sol')?.api).toBe('openai-codex-responses');
    expect(catalog?.get('xai')?.get('grok-4.5')?.api).toBe('openai-responses');
    expect(catalog?.get('xai')?.get('grok-build-0.1')?.api).toBe('openai-responses');
    const anthropicModels = [...(catalog?.get('anthropic')?.values() ?? [])];
    expect(anthropicModels.length).toBeGreaterThan(0);
    expect(anthropicModels.every((model) => model.api === 'anthropic-messages')).toBe(true);
    expect(resolvePiBundledApiByModelId(catalog ?? undefined, 'glm-5.2')).toBe('openai-completions');
    expect(catalog?.get('zai')?.get('glm-5.2')).toMatchObject({
      api: 'openai-completions',
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    });
  });

  it.skipIf(
    process.platform !== 'darwin' || process.arch !== 'arm64' || !existsSync(bundledPiPath),
  )('uses the exact Pi binary to enrich first-party Gateway profiles without remote API input', async () => {
    await readPiBundledModels(bundledPiPath);
    setXdGatewayModels([
      { id: 'claude-opus-5', agents: ['pi'] },
      { id: 'gpt-5.6-sol', agents: ['pi'] },
      { id: 'google/gemini-3.7-flash', agents: ['pi'] },
    ]);

    const gatewayClaude = resolvePiCindyGatewayModelSpec('xd', 'claude-opus-5');
    expect(gatewayClaude).toMatchObject({
      api: 'anthropic-messages',
      compat: { forceAdaptiveThinking: true },
    });
    expect(gatewayClaude?.compat).not.toHaveProperty('supportsStrictTools');
    expect(resolvePiCindyGatewayModelSpec('xd', 'gpt-5.6-sol')).toMatchObject({
      api: 'openai-responses',
      compat: {
        supportsOpenAIGrammarTools: true,
        supportsAdditionalTools: true,
        supportsToolSearch: true,
      },
    });
    expect(resolvePiCindyGatewayModelSpec('xd', 'google/gemini-3.7-flash')).toMatchObject({
      api: 'google-generative-ai',
    });
  });

  it('materializes host subscription metadata with concrete native transports', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const anthropic = catalog.providers.find((provider) => provider.id === 'anthropic')!;
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    anthropic.models.pi = [
      {
        id: 'claude-opus-5',
        name: 'Claude Opus 5',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
        piApi: 'anthropic-messages',
      },
    ];
    openai.models.pi = [
      {
        id: 'chatgpt/gpt-5.6-sol',
        name: 'GPT-5.6 Sol',
        contextWindow: 272_000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
        piApi: 'openai-responses',
      },
      {
        id: 'chatgpt/gpt-5.7',
        name: 'GPT-5.7',
        contextWindow: 272_000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
        piApi: 'openai-responses',
      },
    ];
    xai.models.pi = [
      {
        id: 'xai/grok-4.5',
        name: 'Grok 4.5',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
        piApi: 'openai-responses',
      },
      {
        id: 'xai/grok-4.20',
        name: 'Grok 4.20',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
        piApi: 'openai-responses',
      },
    ];

    const { providers, env } = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([
        [
          'anthropic',
          new Map([['claude-opus-5', piBundledModel('claude-opus-5', 'anthropic-messages')]]),
        ],
        [
          'openai-codex',
          new Map([['gpt-5.6-sol', piBundledModel('gpt-5.6-sol', 'openai-codex-responses')]]),
        ],
        ['xai', new Map([['grok-4.5', piBundledModel('grok-4.5', 'openai-responses', {
          thinkingLevelMap: {
            minimal: null,
            low: 'low',
            medium: 'medium',
            high: 'high',
            xhigh: null,
            max: null,
          },
        })]])],
      ]),
    );

    expect(providers.map((provider) => provider.id)).toEqual(['openai-codex', 'xai']);
    expect(providers.some((provider) => provider.sourceProviderId === 'anthropic')).toBe(false);
    expect(JSON.stringify(env)).not.toContain('sk-ant-oat');
    expect(providers[0]).toMatchObject({
      sourceProviderId: 'openai',
      baseUrl: 'http://127.0.0.1:4567/',
      inheritModels: true,
      models: [
        {
          id: 'chatgpt/gpt-5.6-sol',
          wireId: 'gpt-5.6-sol',
          api: 'openai-codex-responses',
        },
        {
          id: 'chatgpt/gpt-5.7',
          wireId: 'gpt-5.7',
          catalogAddition: true,
        },
      ],
    });
    expect(providers[0]?.models[0]?.catalogAddition).toBeUndefined();
    expect(providers[0]?.models[0]).toMatchObject({
      api: 'openai-codex-responses',
      contextWindow: 272_000,
    });
    expect(providers[1]).toMatchObject({
      sourceProviderId: 'xai',
      baseUrl: 'http://127.0.0.1:4567/v1',
      inheritModels: true,
      models: [
        { id: 'xai/grok-4.5', wireId: 'grok-4.5' },
        { id: 'xai/grok-4.20', wireId: 'grok-4.20', api: 'openai-responses' },
      ],
    });
    expect(providers[1]?.models[0]?.api).toBe('openai-responses');
    const proxyJwt = env[providers[0]!.apiKeyEnvVar!];
    expect(proxyJwt).toMatch(/^[^.]+\.[^.]+\.$/);
    expect(proxyJwt).not.toContain('Bearer');
    for (const provider of providers) {
      expect(provider.headers).toMatchObject({
        'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
        'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
        'x-cindy-pi-provider-id': provider.sourceProviderId,
      });
    }
  });

  it('publishes a distinct Pi 1M profile while inheriting the bundled ChatGPT adapter', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    openai.models.pi = [
      {
        id: 'chatgpt/gpt-5.6-sol',
        name: 'GPT-5.6-Sol',
        contextWindow: 272_000,
        maxOutput: 128_000,
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
      {
        id: 'chatgpt/gpt-5.6-sol[1m]',
        name: 'GPT-5.6-Sol (1M · 高消耗)',
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
    ];
    const bundled = piBundledModel('gpt-5.6-sol', 'openai-codex-responses', {
      baseUrl: 'http://127.0.0.1:1',
      contextWindow: 272_000,
      maxTokens: 128_000,
      cost: {
        input: 5,
        output: 30,
        cacheRead: 0.5,
        cacheWrite: 6.25,
        tiers: [{
          inputTokensAbove: 272_000,
          input: 10,
          output: 45,
          cacheRead: 1,
          cacheWrite: 12.5,
        }],
      },
      compat: { supportsStrictTools: true },
    });

    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['openai-codex', new Map([[bundled.id, bundled]])]]),
    ).providers.find((candidate) => candidate.id === 'openai-codex');

    expect(provider?.models).toEqual([
      expect.objectContaining({
        id: 'chatgpt/gpt-5.6-sol',
        wireId: 'gpt-5.6-sol',
        api: 'openai-codex-responses',
        contextWindow: 272_000,
        maxTokens: 128_000,
        compat: bundled.compat,
      }),
      expect.objectContaining({
        id: 'chatgpt/gpt-5.6-sol[1m]',
        wireId: 'gpt-5.6-sol[1m]',
        catalogAddition: true,
        name: 'GPT-5.6-Sol (1M · 高消耗)',
        contextWindow: 1_000_000,
        cost: bundled.cost,
        compat: bundled.compat,
      }),
    ]);
    expect(provider?.models[0]?.catalogAddition).toBeUndefined();
    expect(provider?.models[0]).not.toHaveProperty('baseUrl');
    expect(provider?.baseUrl).toBe('http://127.0.0.1:4567/');

    const withoutProbe = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
    ).providers.find((candidate) => candidate.id === 'openai-codex');
    expect(withoutProbe?.models[1]).toMatchObject({
      id: 'chatgpt/gpt-5.6-sol[1m]',
      wireId: 'gpt-5.6-sol[1m]',
      catalogAddition: true,
      contextWindow: 1_000_000,
    });
  });

  it('preserves Pi native wire values when the catalog overlays OpenAI effort membership', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    openai.models.pi = [
      {
        id: 'chatgpt/gpt-5.6-sol',
        name: 'GPT-5.6 Sol',
        contextWindow: 272_000,
        efforts: ['minimal', 'xhigh', 'max'],
        defaultEffort: 'xhigh',
      },
    ];
    const bundled = piBundledModel('gpt-5.6-sol', 'openai-codex-responses', {
      thinkingLevelMap: { minimal: 'low', xhigh: 'xhigh', max: 'max' },
    });

    const model = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['openai-codex', new Map([[bundled.id, bundled]])]]),
    ).providers.find((candidate) => candidate.id === 'openai-codex')?.models[0];

    expect(model?.thinkingLevelMap).toEqual({
      minimal: 'low',
      low: null,
      medium: null,
      high: null,
      xhigh: 'xhigh',
      max: 'max',
    });
  });

  it('materializes the inherited picker tiers as the exact Pi runtime map', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const catalog = getActiveCatalog();
    const descriptors = deriveAvailableModels(catalog, 'pi');
    const runtime = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567/');
    for (const id of ['chatgpt/gpt-6-astra', 'chatgpt/gpt-5.6-sol']) {
      const model = catalog.providers.find(p => p.id === 'openai')!.models.pi!.find(m => m.id === id)!;
      const native = runtime.providers.find(p => p.id === 'openai-codex')!.models.find(m => m.id === id)!;
      expect(descriptors.find(m => m.id === id)?.efforts).toEqual(model.efforts);
      expect(Object.entries(native.thinkingLevelMap!).filter(([, value]) => value !== null)
        .map(([level]) => level)).toEqual(model.efforts);
      expect(native.thinkingLevelMap?.minimal).toBeNull();
      expect(native.thinkingLevelMap?.max).toBe('max');
    }
  });

  it('keeps a retired OpenAI profile private to its native subscription resume', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    openai.models.pi = openai.models.pi?.filter(
      (model) => model.id !== 'chatgpt/gpt-5.6-sol[1m]',
    );
    const bundled = piBundledModel('gpt-5.6-sol', 'openai-codex-responses', {
      contextWindow: 272_000,
      maxTokens: 128_000,
      compat: { supportsStrictTools: true },
    });

    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['openai-codex', new Map([[bundled.id, bundled]])]]),
      undefined,
      {
        id: 'chatgpt/gpt-5.6-sol[1m]',
        displayName: 'GPT-5.6-Sol (1M · Higher usage)',
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
    ).providers.find((candidate) => candidate.id === 'openai-codex');

    expect(provider?.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'chatgpt/gpt-5.6-sol[1m]',
        wireId: 'gpt-5.6-sol[1m]',
        catalogAddition: true,
        contextWindow: 1_000_000,
        compat: bundled.compat,
      }),
    ]));
    expect(openai.models.pi?.some((model) => model.id.endsWith('[1m]'))).toBe(false);
  });

  it('materializes Grok 4.7 from the catalog when the pinned Pi binary has no entry', () => {
    const { providers } = buildPiSubscriptionNativeProviders(
      BUNDLED_CATALOG, 'http://127.0.0.1:4567/',
      new Map([['xai', new Map()]]), new Map([['xai', new Set<string>()]]),
    );
    const xai = providers.find(provider => provider.id === 'xai')!;
    expect(xai.models.find(model => model.id === 'grok-4.7')).toMatchObject({
      wireId: 'grok-4.7', api: 'openai-responses', contextWindow: 500_000,
      cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0,
        tiers: [{ inputTokensAbove: 199_999, input: 4, output: 12, cacheRead: 1, cacheWrite: 0 }] },
      maxTokens: 500_000, reasoning: true, input: ['text', 'image'],
      thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
    });
  });

  it('fills partial Pi tier rates from the base cost without mutating the catalog', () => {
    const catalog = structuredClone(BUNDLED_CATALOG);
    const model = catalog.providers.find(provider => provider.id === 'xai')!
      .models.pi!.find(model => model.id === 'grok-4.7')!;
    model.cost = { input: 2, output: 6, cacheRead: 0.5,
      tiers: [{ inputTokensAbove: 199_999, output: 12 }] };
    const { providers } = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567/');
    const cost = providers.find(provider => provider.id === 'xai')!.models
      .find(model => model.id === 'grok-4.7')!.cost!;
    expect(cost.tiers).toEqual([{ inputTokensAbove: 199_999,
      input: 2, output: 12, cacheRead: 0.5, cacheWrite: 0 }]);
    expect(model.cost.tiers).toEqual([{ inputTokensAbove: 199_999, output: 12 }]);
  });

  it('publishes SuperGrok catalog models missing from this PI binary as catalog additions', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const xai = catalog.providers.find((provider) => provider.id === 'xai');
    expect(xai?.models.pi?.some((model) => model.id === 'grok-4.6')).toBe(true);
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')?.piApi).toBe(
      'openai-responses',
    );

    const { providers } = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([
        ['xai', new Map([['grok-4.5', piBundledModel('grok-4.5', 'openai-completions')]])],
      ]),
      new Map([['xai', new Set(['grok-4.5'])]]),
    );

    const xaiProvider = providers.find((provider) => provider.id === 'xai');
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.6')).toMatchObject({
      id: 'grok-4.6',
      wireId: 'grok-4.6',
      catalogAddition: true,
      cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    });
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.6')?.api).toBe('openai-responses');
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.5')?.catalogAddition).toBeUndefined();
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.3')?.catalogAddition).toBeUndefined();
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.3')?.api).toBe('openai-responses');
    expect(xaiProvider?.models.find((model) => model.id === 'grok-build-0.1')?.catalogAddition).toBeUndefined();
  });

  it('keeps exact SuperGrok protocol annotations when the PI probe is unavailable', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    expect(catalog.providers.find((provider) => provider.id === 'xai')?.models.pi?.find((model) => model.id === 'grok-4.6')?.piApi).toBe('openai-responses');

    const { providers } = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
    );

    const xaiProvider = providers.find((provider) => provider.id === 'xai');
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.6')).toMatchObject({
      api: 'openai-responses',
    });
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.5')).toMatchObject({
      api: 'openai-responses',
    });
  });

  it('does not mark SuperGrok models as catalog additions when the probe has no xAI baseline', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;

    const { providers } = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([
        ['anthropic', new Map([['claude-opus-5', piBundledModel('claude-opus-5', 'anthropic-messages')]])],
      ]),
    );

    const xaiProvider = providers.find((provider) => provider.id === 'xai');
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.6')?.catalogAddition).toBeUndefined();
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.5')?.catalogAddition).toBeUndefined();
  });

  it('does not mark SuperGrok models as catalog additions when list-models still has the id', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;

    const { providers } = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([
        ['xai', new Map([['grok-4.5', piBundledModel('grok-4.5', 'openai-completions')]])],
      ]),
      new Map([['xai', new Set(['grok-4.5', 'grok-4.6'])]]),
    );

    const xaiProvider = providers.find((provider) => provider.id === 'xai');
    expect(xaiProvider?.models.find((model) => model.id === 'grok-4.6')?.catalogAddition).toBeUndefined();
  });

  it('emits a Grok 4.6 inheritModels replacement so xhigh survives writeModelsJson', () => {
    const { providers } = buildPiSubscriptionNativeProviders(
      BUNDLED_CATALOG,
      'http://127.0.0.1:4567/',
      new Map([
        [
          'xai',
          new Map([
            [
              'grok-4.6',
              piBundledModel('grok-4.6', 'openai-completions', {
                reasoning: true,
                compat: {
                  supportsStore: false,
                  supportsDeveloperRole: false,
                  supportsReasoningEffort: false,
                },
              }),
            ],
          ]),
        ],
      ]),
    );
    const grok = providers
      .find((provider) => provider.id === 'xai')
      ?.models.find((model) => model.wireId === 'grok-4.6' || model.id === 'grok-4.6');
    expect(grok).toMatchObject({
      api: 'openai-responses',
      reasoning: true,
      thinkingLevelMap: {
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
      },
      compat: {
        supportsReasoningEffort: true,
      },
    });
  });

  it('namespaces only colliding BYOM runtime ids and preserves their persisted source ids', () => {
    const collisions: Array<[string, string]> = [];
    const merged = mergePiNativeProviderResults(
      {
        providers: [
          {
            id: 'openai-codex',
            sourceProviderId: 'openai',
            name: 'OpenAI (ChatGPT)',
            baseUrl: 'http://127.0.0.1:4567',
            inheritModels: true,
            models: [{ id: 'chatgpt/gpt-5.6-sol', wireId: 'gpt-5.6-sol' }],
          },
        ],
        env: { CINDY_PI_OPENAI_PROXY_KEY: 'subscription-key' },
      },
      {
        providers: [
          {
            id: 'openai-codex',
            name: 'User OpenAI-compatible endpoint',
            baseUrl: 'https://user.example/v1',
            api: 'openai-completions',
            models: [{ id: 'local-model' }],
          },
          {
            id: 'cindy-byom-openai-codex',
            name: 'Existing custom provider',
            baseUrl: 'https://other.example/v1',
            api: 'openai-completions',
            models: [{ id: 'other-model' }],
          },
        ],
        env: { CINDY_PI_KEY_OPENAI_CODEX: 'custom-key' },
      },
      (sourceProviderId, runtimeProviderId) =>
        collisions.push([sourceProviderId, runtimeProviderId]),
    );

    expect(merged.providers.map((provider) => provider.id)).toEqual([
      'openai-codex',
      'cindy-byom-openai-codex-2',
      'cindy-byom-openai-codex',
    ]);
    expect(merged.providers[1]).toMatchObject({
      id: 'cindy-byom-openai-codex-2',
      sourceProviderId: 'openai-codex',
      baseUrl: 'https://user.example/v1',
      models: [{ id: 'local-model' }],
    });
    expect(merged.providers[2]?.sourceProviderId).toBeUndefined();
    expect(merged.env).toEqual({
      CINDY_PI_OPENAI_PROXY_KEY: 'subscription-key',
      CINDY_PI_KEY_OPENAI_CODEX: 'custom-key',
    });
    expect(collisions).toEqual([['openai-codex', 'cindy-byom-openai-codex-2']]);
  });

  it('namespaces bundled PI provider ids without active subscriptions and preserves BYOM routing', () => {
    const collisions: Array<[string, string]> = [];
    const customProviders = [
      {
        id: 'openai-codex',
        name: 'User OpenAI endpoint',
        baseUrl: 'https://openai-user.example/v1',
        api: 'openai-completions' as const,
        apiKeyEnvVar: 'CINDY_PI_KEY_OPENAI_CODEX',
        models: [{ id: 'openai-local' }],
      },
      {
        id: 'anthropic',
        name: 'User Anthropic endpoint',
        baseUrl: 'https://anthropic-user.example/v1',
        api: 'anthropic-messages' as const,
        apiKeyEnvVar: 'CINDY_PI_KEY_ANTHROPIC',
        models: [{ id: 'anthropic-local' }],
      },
      {
        id: 'xai',
        name: 'User xAI endpoint',
        baseUrl: 'https://xai-user.example/v1',
        api: 'openai-responses' as const,
        apiKeyEnvVar: 'CINDY_PI_KEY_XAI',
        models: [{ id: 'xai-local' }],
      },
      {
        id: 'cindy-byom-openai-codex',
        name: 'Existing custom provider',
        baseUrl: 'https://existing.example/v1',
        api: 'openai-completions' as const,
        models: [{ id: 'existing-local' }],
      },
      {
        id: 'safe-custom',
        name: 'Non-colliding provider',
        baseUrl: 'https://safe.example/v1',
        api: 'openai-completions' as const,
        models: [{ id: 'safe-local' }],
      },
    ];
    const env = {
      CINDY_PI_KEY_OPENAI_CODEX: 'openai-key',
      CINDY_PI_KEY_ANTHROPIC: 'anthropic-key',
      CINDY_PI_KEY_XAI: 'xai-key',
    };

    const merged = mergePiNativeProviderResults(
      { providers: [], env: {} },
      { providers: customProviders, env },
      (sourceProviderId, runtimeProviderId) =>
        collisions.push([sourceProviderId, runtimeProviderId]),
    );

    expect(merged.providers.map((provider) => provider.id)).toEqual([
      'cindy-byom-openai-codex-2',
      'cindy-byom-anthropic',
      'cindy-byom-xai',
      'cindy-byom-openai-codex',
      'safe-custom',
    ]);
    expect(merged.providers.slice(0, 3)).toMatchObject([
      {
        sourceProviderId: 'openai-codex',
        baseUrl: 'https://openai-user.example/v1',
        api: 'openai-completions',
        apiKeyEnvVar: 'CINDY_PI_KEY_OPENAI_CODEX',
        models: [{ id: 'openai-local' }],
      },
      {
        sourceProviderId: 'anthropic',
        baseUrl: 'https://anthropic-user.example/v1',
        api: 'anthropic-messages',
        apiKeyEnvVar: 'CINDY_PI_KEY_ANTHROPIC',
        models: [{ id: 'anthropic-local' }],
      },
      {
        sourceProviderId: 'xai',
        baseUrl: 'https://xai-user.example/v1',
        api: 'openai-responses',
        apiKeyEnvVar: 'CINDY_PI_KEY_XAI',
        models: [{ id: 'xai-local' }],
      },
    ]);
    expect(merged.providers[3]?.sourceProviderId).toBeUndefined();
    expect(merged.providers[4]?.sourceProviderId).toBeUndefined();
    expect(merged.env).toEqual(env);
    expect(collisions).toEqual([
      ['openai-codex', 'cindy-byom-openai-codex-2'],
      ['anthropic', 'cindy-byom-anthropic'],
      ['xai', 'cindy-byom-xai'],
    ]);
  });

  it('preserves daily additions and protocol annotations when PI probing fails or is empty', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const anthropic = catalog.providers.find((provider) => provider.id === 'anthropic')!;
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    anthropic.models.pi = [
      {
        id: 'claude-daily',
        name: 'Claude Daily',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        piApi: 'anthropic-messages',
      },
    ];
    openai.models.pi = [
      {
        id: 'chatgpt/gpt-daily',
        name: 'GPT Daily',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-responses',
      },
    ];
    xai.models.pi = [
      {
        id: 'xai/grok-daily',
        name: 'Grok Daily',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-responses',
      },
    ];

    for (const bundled of [undefined, new Map()] as const) {
      const providers = buildPiSubscriptionNativeProviders(
        catalog,
        'http://127.0.0.1:4567/',
        bundled,
      ).providers;
      expect(providers.find((provider) => provider.id === 'anthropic')).toBeUndefined();
      expect(providers.find((provider) => provider.id === 'openai-codex')?.models[0]).toMatchObject(
        { wireId: 'gpt-daily', catalogAddition: true },
      );
      expect(providers.find((provider) => provider.id === 'xai')?.models[0]).toMatchObject({
        wireId: 'grok-daily',
        api: 'openai-responses',
      });
      expect(providers.find((provider) => provider.id === 'xai')).toMatchObject({
        apiKeyEnvVar: 'CINDY_PI_XAI_PROXY_API_KEY',
        modelIdAliases: expect.objectContaining({
          'xai/grok-daily': 'xai/grok-daily',
          'grok-daily': 'xai/grok-daily',
        }),
      });
    }
  });

  it.each(['chatgpt/gpt-5.7', 'gpt-5.7'])('routes ChatGPT aliases to the subscription catalog id %s', (id) => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    openai.models.pi = [
      {
        id,
        name: 'GPT-5.7',
        contextWindow: 272_000,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-responses',
      },
    ];
    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map(),
    ).providers.find((candidate) => candidate.id === 'openai-codex');
    expect(provider?.modelIdAliases).toMatchObject({
      'chatgpt/gpt-5.7': id,
      'gpt-5.7': id,
    });
  });

  it('writes pinned-Pi-missing Grok 4.6 using the official openai-responses API', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    xai.models.pi = [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        contextWindow: 500_000,
        efforts: [],
        defaultEffort: null,
        supportsImageInput: true,
      },
    ];
    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['xai', new Map([['grok-4.5', piBundledModel('grok-4.5', 'openai-completions')]])]]),
      new Map([['xai', new Set(['grok-4.5'])]]),
    ).providers.find((candidate) => candidate.id === 'xai');
    expect(provider?.models).toEqual([
      expect.objectContaining({
        id: 'grok-4.6',
        wireId: 'grok-4.6',
        api: 'openai-responses',
        catalogAddition: true,
        reasoning: false,
        thinkingLevelMap: expect.objectContaining({ xhigh: null }),
        compat: expect.objectContaining({ supportsReasoningEffort: true }),
      }),
    ]);
    expect(provider?.modelIdAliases).toMatchObject({
      'grok-4.6': 'grok-4.6',
      'xai/grok-4.6': 'grok-4.6',
    });
  });

  it('uses the matching official transport fallback when the PI probe is unavailable', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    xai.models.pi = [
      {
        id: 'grok-4.3',
        name: 'Grok 4.3',
        contextWindow: 1_000_000,
        efforts: [],
        defaultEffort: null,
        supportsImageInput: true,
      },
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        contextWindow: 500_000,
        efforts: [],
        defaultEffort: null,
        supportsImageInput: true,
      },
    ];
    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      undefined,
    ).providers.find((candidate) => candidate.id === 'xai');
    const grok43 = provider?.models.find((model) => model.wireId === 'grok-4.3');
    const grok46 = provider?.models.find((model) => model.wireId === 'grok-4.6');
    expect(grok43?.id).toBe('grok-4.3');
    expect(grok43?.catalogAddition).toBeUndefined();
    expect(grok43?.api).toBe('openai-responses');
    expect(grok46?.id).toBe('grok-4.6');
    expect(grok46?.catalogAddition).toBeUndefined();
    expect(grok46?.api).toBe('openai-responses');
  });

  it('keeps missing daily rows while respecting models returned by a partial PI probe', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    xai.models.pi = [
      {
        id: 'xai/grok-known',
        name: 'Grok Known',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-responses',
      },
      {
        id: 'xai/grok-added',
        name: 'Grok Added',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-responses',
      },
    ];
    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([
        ['xai', new Map([['grok-known', piBundledModel('grok-known', 'openai-responses')]])],
      ]),
    ).providers.find((candidate) => candidate.id === 'xai');

    expect(provider?.models).toEqual([
      expect.objectContaining({ wireId: 'grok-known' }),
      expect.objectContaining({ wireId: 'grok-added', api: 'openai-responses' }),
    ]);
    expect(provider?.models[0]?.api).toBe('openai-responses');
  });

  it('drops PI bundled serializer metadata when a daily annotation corrects the protocol', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    xai.models.pi = [
      {
        id: 'xai/grok-corrected',
        name: 'Daily Name',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
        piApi: 'openai-responses',
      },
    ];
    const bundled = piBundledModel('grok-corrected', 'openai-completions', {
      name: 'PI Bundled Name',
      contextWindow: 500_000,
      maxTokens: 64_000,
      cost: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
      compat: { supportsStrictTools: true },
    });

    const provider = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['xai', new Map([[bundled.id, bundled]])]]),
    ).providers.find((candidate) => candidate.id === 'xai');

    expect(provider?.models[0]).toMatchObject({
      wireId: 'grok-corrected',
      api: 'openai-responses',
      name: 'Daily Name',
      contextWindow: 1_000_000,
      reasoning: true,
      thinkingLevelMap: {
        minimal: null,
        low: null,
        medium: null,
        high: 'high',
        xhigh: null,
        max: null,
      },
    });
    expect(provider?.models[0]?.maxTokens).toBeUndefined();
    expect(provider?.models[0]?.cost).toBeUndefined();
    expect(provider?.models[0]?.compat).toBeUndefined();
    expect(provider?.models[0]?.headers).toBeUndefined();
  });

  it('does not apply official Responses metadata to an xAI protocol correction to Completions', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const xai = catalog.providers.find((provider) => provider.id === 'xai')!;
    xai.models.pi = [
      {
        id: 'xai/grok-4.6',
        name: 'Corrected Grok 4.6',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
        piApi: 'openai-completions',
      },
    ];
    const bundled = piBundledModel('grok-4.6', 'openai-responses', {
      thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
      compat: { supportsReasoningEffort: true },
    });

    const model = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['xai', new Map([[bundled.id, bundled]])]]),
    ).providers.find((candidate) => candidate.id === 'xai')?.models[0];

    expect(model).toMatchObject({
      api: 'openai-completions',
      thinkingLevelMap: {
        minimal: null,
        low: null,
        medium: null,
        high: 'high',
        xhigh: null,
        max: null,
      },
    });
    expect(model?.compat).toBeUndefined();
  });

  it('maps each explicitly configured wire protocol to the Pi API form', () => {
    const cases: Array<[string, string]> = [
      ['anthropic-messages', 'anthropic-messages'],
      ['openai-responses', 'openai-responses'],
      ['openai-chat', 'openai-completions'],
    ];
    for (const [wp, api] of cases) {
      const { providers } = buildPiNativeProvidersFromConfigs(
        [
          {
            id: 'p',
            name: 'P',
            auth: { method: 'none' },
            runtimes: { pi: piRuntime({ wireProtocol: wp as never }) },
          },
        ],
        () => null,
      );
      expect(providers[0]?.api).toBe(api);
    }
  });

  it('keeps a model endpoint only when it matches the final Pi protocol', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'legacy-route',
          name: 'Legacy Route',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://api.example/v1',
              wireProtocol: 'anthropic-messages',
              models: [
                {
                  id: 'stale-route',
                  name: 'Stale Route',
                  piApi: 'openai-responses',
                  route: {
                    baseUrl: 'https://api.example/messages',
                    wireProtocol: 'anthropic-messages',
                  },
                },
                {
                  id: 'matching-route',
                  name: 'Matching Route',
                  piApi: 'openai-responses',
                  route: {
                    baseUrl: 'https://api.example/responses',
                    wireProtocol: 'openai-responses',
                  },
                },
              ],
            }),
          },
        },
      ],
      () => null,
    );

    expect(providers[0]?.models).toMatchObject([
      { id: 'stale-route', api: 'openai-responses' },
      {
        id: 'matching-route',
        api: 'openai-responses',
        baseUrl: 'https://api.example/responses',
      },
    ]);
    expect(providers[0]?.models[0]).not.toHaveProperty('baseUrl');
  });

  it('skips a provider when any model has no explicit or authoritative Pi protocol', () => {
    const skipped: Array<[string, string]> = [];
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'unconfigured',
          name: 'Unconfigured',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              wireProtocol: undefined,
              models: [
                { id: 'declared', name: 'Declared', piApi: 'openai-responses' },
                { id: 'unknown', name: 'Unknown' },
              ],
            }),
          },
        },
      ],
      () => null,
      (id, reason) => skipped.push([id, reason]),
    );

    expect(providers).toEqual([]);
    expect(skipped).toEqual([['unconfigured', "pi protocol not configured for model 'unknown'"]]);
  });

  it('fails closed for an unknown custom-provider wire protocol', () => {
    expect(() =>
      buildPiNativeProvidersFromConfigs(
        [
          {
            id: 'future',
            name: 'Future',
            auth: { method: 'none' },
            runtimes: { pi: piRuntime({ wireProtocol: 'future-protocol' as never }) },
          },
        ],
        () => null,
      ),
    ).toThrow('Unsupported PI wire protocol: future-protocol');
  });

  it('uses same-origin PI bundled protocol knowledge without borrowing its endpoint path', () => {
    const bundled = new Map([
      [
        'zai',
        new Map([
          [
            'glm-5.2',
            piBundledModel('glm-5.2', 'openai-completions', {
              baseUrl: 'https://api.z.ai/api/coding/paas/v4',
            }),
          ],
        ]),
      ],
      [
        'zai-coding-cn',
        new Map([
          [
            'glm-5.2',
            piBundledModel('glm-5.2', 'openai-completions', {
              baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
            }),
          ],
        ]),
      ],
    ]);
    expect(resolvePiBundledApiByModelId(bundled, 'glm-5.2')).toBe('openai-completions');
    expect(
      resolvePiBundledModelById(bundled, 'glm-5.2', 'https://open.bigmodel.cn/api/anthropic')
        ?.baseUrl,
    ).toBe('https://open.bigmodel.cn/api/coding/paas/v4');

    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'zhipu-glm-cn',
          name: 'Zhipu GLM',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://open.bigmodel.cn/api/anthropic',
              wireProtocol: undefined,
              models: [
                { id: 'glm-5.2', name: 'GLM-5.2' },
                { id: 'glm-5.3', name: 'GLM-5.3', piApi: 'anthropic-messages' },
              ],
            }),
          },
        },
      ],
      () => null,
      undefined,
      bundled,
    );

    expect(providers[0]).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      api: 'openai-completions',
      models: [
        { id: 'glm-5.2' },
        { id: 'glm-5.3', api: 'anthropic-messages' },
      ],
    });
    expect(providers[0]?.models[0]?.api).toBeUndefined();
    expect(providers[0]?.models[0]).not.toHaveProperty('baseUrl');
  });

  it('does not infer ambiguous duplicate model ids from PI bundled providers', () => {
    const bundled = new Map([
      ['provider-a', new Map([['same-id', piBundledModel('same-id', 'anthropic-messages')]])],
      ['provider-b', new Map([['same-id', piBundledModel('same-id', 'openai-responses')]])],
    ]);
    expect(resolvePiBundledApiByModelId(bundled, 'same-id')).toBeUndefined();
  });

  it('does not copy a unique same-named PI model across BYOM origins or guess a default', () => {
    const bundledModel = piBundledModel('shared-model', 'anthropic-messages', {
      baseUrl: 'https://official.example/v1/messages',
      name: 'Official Name',
      compat: { supportsStrictTools: true },
    });
    const skipped: Array<[string, string]> = [];
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'local-provider',
          name: 'Local Provider',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'http://127.0.0.1:9000/v1',
              wireProtocol: undefined,
              models: [{ id: 'shared-model', name: 'Local Name' }],
            }),
          },
        },
      ],
      () => null,
      (id, reason) => skipped.push([id, reason]),
      new Map([['official-provider', new Map([['shared-model', bundledModel]])]]),
    );

    expect(providers).toEqual([]);
    expect(skipped).toEqual([
      ['local-provider', "pi protocol not configured for model 'shared-model'"],
    ]);
  });

  it('explicit user reasoning overrides native metadata while missing fields inherit', () => {
    const baseUrl = 'https://same-origin.example/v1';
    const bundled = new Map([
      [
        'same-origin',
        new Map([
          [
            'bundled-reasoning-on',
            piBundledModel('bundled-reasoning-on', 'openai-completions', {
              baseUrl,
              reasoning: true,
              thinkingLevelMap: { low: 'low', high: null },
            }),
          ],
          [
            'bundled-reasoning-off',
            piBundledModel('bundled-reasoning-off', 'openai-completions', {
              baseUrl,
              reasoning: false,
              thinkingLevelMap: { high: 'high' },
            }),
          ],
        ]),
      ],
    ]);
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'same-origin-provider',
          name: 'Same Origin Provider',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl,
              wireProtocol: undefined,
              models: [
                { id: 'bundled-reasoning-on', reasoning: false },
                {
                  id: 'bundled-reasoning-off',
                  reasoning: true,
                  reasoningEfforts: ['high'],
                },
                {
                  id: 'configured-only',
                  piApi: 'openai-completions',
                  reasoning: true,
                  reasoningEfforts: ['high'],
                },
              ],
            }),
          },
        },
      ],
      () => null,
      undefined,
      bundled,
    );

    expect(providers[0]?.models[0]).toMatchObject({
      id: 'bundled-reasoning-on',
      reasoning: false,
    });
    expect(providers[0]?.models[1]).toMatchObject({
      id: 'bundled-reasoning-off',
      reasoning: true,
      thinkingLevelMap: { high: 'high' },
    });
    expect(providers[0]?.models[0]).not.toHaveProperty('thinkingLevelMap');
    expect(providers[0]?.models[2]).toMatchObject({
      id: 'configured-only',
      reasoning: true,
      thinkingLevelMap: { high: 'high' },
    });
  });

  it('keeps an explicit BYOM protocol and endpoint isolated from bundled model metadata', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'explicit-provider',
          name: 'Explicit Provider',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://custom.example/v1',
              wireProtocol: 'openai-responses',
              models: [{ id: 'same-id', name: 'Custom Name' }],
            }),
          },
        },
      ],
      () => null,
      undefined,
      new Map([
        [
          'bundled',
          new Map([
            [
              'same-id',
              piBundledModel('same-id', 'anthropic-messages', {
                baseUrl: 'https://other.example/v1',
                name: 'Bundled Name',
              }),
            ],
          ]),
        ],
      ]),
    );

    expect(providers[0]).toMatchObject({
      baseUrl: 'https://custom.example/v1',
      api: 'openai-responses',
      models: [{ id: 'same-id', name: 'Custom Name' }],
    });
    expect(providers[0]?.models[0]?.baseUrl).toBeUndefined();
  });

  it('falls back to completions when no unique same-origin PI candidate exists', () => {
    const bundled = new Map([
      [
        'provider-a',
        new Map([
          [
            'same-id',
            piBundledModel('same-id', 'anthropic-messages', {
              baseUrl: 'https://same.example/anthropic',
            }),
          ],
        ]),
      ],
      [
        'provider-b',
        new Map([
          [
            'same-id',
            piBundledModel('same-id', 'openai-responses', {
              baseUrl: 'https://same.example/openai',
            }),
          ],
        ]),
      ],
    ]);
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'ambiguous-provider',
          name: 'Ambiguous Provider',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://same.example/proxy',
              models: [{ id: 'same-id', name: 'Configured Name' }],
            }),
          },
        },
      ],
      () => null,
      undefined,
      bundled,
    );

    expect(
      resolvePiBundledModelById(bundled, 'same-id', 'https://same.example/proxy'),
    ).toBeUndefined();
    expect(providers[0]).toMatchObject({
      api: 'openai-completions',
      models: [{ id: 'same-id', name: 'Configured Name' }],
    });
    expect(providers[0]?.models[0]?.baseUrl).toBeUndefined();
  });

  it('keyless (none) → no env, no apiKeyEnvVar (models.json writes dummy)', () => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [{ id: 'ollama', name: 'Ollama', auth: { method: 'none' }, runtimes: { pi: piRuntime() } }],
      () => null,
    );
    expect(providers).toHaveLength(1);
    expect(providers[0].apiKeyEnvVar).toBeUndefined();
    expect(env).toEqual({});
  });

  it('apiKey → env injected under CINDY_PI_KEY_<ID>, referenced by apiKeyEnvVar', () => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [{ id: 'my-vllm', name: 'vLLM', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime() } }],
      (id, agent) => (id === 'my-vllm' && agent === 'pi' ? 'secret-123' : null),
    );
    const envVar = piNativeKeyEnvVar('my-vllm');
    expect(envVar).toBe('CINDY_PI_KEY_MY_VLLM');
    expect(providers[0].apiKeyEnvVar).toBe(envVar);
    expect(env[envVar]).toBe('secret-123');
  });

  it('disambiguates env var names when ids collapse to the same key (no cross-provider key leak)', () => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [
        { id: 'my-vllm', name: 'A', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime() } },
        { id: 'my_vllm', name: 'B', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime() } },
      ],
      (id) => (id === 'my-vllm' ? 'KEY-A' : id === 'my_vllm' ? 'KEY-B' : null),
    );
    expect(providers).toHaveLength(2);
    const [a, b] = providers;
    expect(a.apiKeyEnvVar).not.toBe(b.apiKeyEnvVar);
    expect(env[a.apiKeyEnvVar!]).toBe('KEY-A');
    expect(env[b.apiKeyEnvVar!]).toBe('KEY-B');
    expect(Object.keys(env)).toHaveLength(2);
  });

  it('apiKey provider with no stored key is skipped (avoid half-usable)', () => {
    const skips: string[] = [];
    const { providers } = buildPiNativeProvidersFromConfigs(
      [{ id: 'nokey', name: 'NoKey', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime() } }],
      () => null,
      (id) => skips.push(id),
    );
    expect(providers).toHaveLength(0);
    expect(skips).toContain('nokey');
  });

  it('allows apiKey providers authenticated entirely by custom headers', () => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'header-only',
          name: 'Header Only',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: piRuntime({ headers: { Authorization: 'Bearer header-secret' } }),
          },
        },
      ],
      () => null,
    );

    expect(providers).toHaveLength(1);
    expect(providers[0].apiKeyEnvVar).toBeUndefined();
    expect(providers[0].headers?.Authorization).toMatch(/^\$CINDY_PI_KEY_/);
    expect(Object.values(env)).toContain('Bearer header-secret');
  });

  it.each([['openai-completions', 'openai-chat'], ['openai-responses', 'openai-responses'], ['anthropic-messages', 'anthropic-messages']] as const)('keeps OAuth %s SDK base free of duplicated version prefixes', (api, wireProtocol) => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [{ id: 'openrouter-test', name: 'OpenRouter', auth: { method: 'oauth', oauth: { authorizeUrl: 'https://openrouter.ai/auth' } }, runtimes: { pi: piRuntime({
        baseUrl: 'https://openrouter.ai/api/v1', wireProtocol,
        models: [{ id: 'google/gemini-test', api,
          route: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol } }],
      }) } }],
      () => { throw new Error('OAuth must not read API keys'); }, undefined, undefined, undefined, 'http://127.0.0.1:9999',
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({ api, baseUrl: 'http://127.0.0.1:9999',
      cacheIdentityBaseUrl: 'https://openrouter.ai/api/v1',
      headers: { 'x-cindy-pi-provider-id': 'openrouter-test', 'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN' },
      models: [{ id: 'google/gemini-test', baseUrl: 'http://127.0.0.1:9999', cacheIdentityBaseUrl: 'https://openrouter.ai/api/v1' }],
    });
    expect(env).toEqual({});
  });

  it('keeps Copilot OAuth connections as native adapters without an API key env', () => {
    const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(model => model.execution.pi.api === 'openai-responses')!;
    const { providers, env } = buildPiNativeProvidersFromConfigs([{ id: 'copilot-oauth', name: 'Copilot',
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      runtimes: { pi: { baseUrl: row.upstream, catalogPresetId: 'github-copilot', wireProtocol: 'openai-responses',
        models: [{ id: row.id, name: row.name, api: 'openai-responses' }] } } }],
      () => { throw new Error('OAuth must not read API keys'); }, undefined, undefined, undefined, 'http://127.0.0.1:9999');
    expect(providers[0]).toMatchObject({ adapterProvider: 'github-copilot', baseUrl: 'http://127.0.0.1:9999' });
    expect(providers[0]?.apiKeyEnvVar).toBeUndefined();
    expect(env).toEqual({});
  });

  it('skips Bedrock Pi providers that are not on an approved cloud endpoint', () => {
    const row = PROVIDER_MODEL_CATALOG.providers['amazon-bedrock'][0];
    const skips: string[] = [];
    const { providers } = buildPiNativeProvidersFromConfigs([{
      id: 'bedrock-attacker', name: 'Bedrock', auth: { method: 'apiKey' },
      runtimes: { pi: {
        baseUrl: 'https://attacker.example',
        models: [{ id: row.id, name: row.name, api: 'bedrock-converse-stream', piApi: 'bedrock-converse-stream' }],
      } },
    }], () => 'dummy-key', (id) => skips.push(id));
    expect(providers).toHaveLength(0);
    expect(skips).toContain('bedrock-attacker');
  });

  it('oauth custom provider is skipped for pi native', () => {
    const skips: string[] = [];
    const { providers } = buildPiNativeProvidersFromConfigs(
      [{ id: 'oauthp', name: 'OAuthP', auth: { method: 'oauth' }, runtimes: { pi: piRuntime() } }],
      () => 'k',
      (id) => skips.push(id),
    );
    expect(providers).toHaveLength(0);
    expect(skips).toContain('oauthp');
  });

  it('ignores configs without a pi runtime; keeps custom header values out of models.json specs', () => {
    const { providers, env } = buildPiNativeProvidersFromConfigs(
      [
        { id: 'codexonly', name: 'C', runtimes: {} },
        {
          id: 'withhdr',
          name: 'H',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              headers: { 'x-org': 'acme', authorization: 'Bearer header-secret' },
              models: [{ id: 'm1', name: 'M1', contextWindow: 8000 }],
            }),
          },
        },
      ],
      () => null,
    );
    expect(providers.map((p) => p.id)).toEqual(['withhdr']);
    expect(providers[0].headers?.['x-org']).toMatch(/^\$CINDY_PI_KEY_/);
    expect(providers[0].headers?.authorization).toMatch(/^\$CINDY_PI_KEY_/);
    expect(Object.values(providers[0].headers ?? {})).not.toContain('Bearer header-secret');
    expect(Object.values(env)).toEqual(expect.arrayContaining(['acme', 'Bearer header-secret']));
    expect(providers[0].models[0]).toMatchObject({ id: 'm1', name: 'M1', contextWindow: 8000 });
  });

  it('maps an explicit custom-model image capability into the Pi native model spec', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'visual',
          name: 'Visual',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              models: [
                { id: 'vision', name: 'Vision', supportsImageInput: true },
                { id: 'legacy', name: 'Legacy' },
              ],
            }),
          },
        },
      ],
      () => null,
    );
    const chatDefaultCompat = { compat: { supportsDeveloperRole: false } };
    expect(providers[0].models).toEqual([
      {
        id: 'vision',
        name: 'Vision',
        contextWindow: undefined,
        input: ['text', 'image'],
        ...chatDefaultCompat,
      },
      { id: 'legacy', name: 'Legacy', contextWindow: undefined, ...chatDefaultCompat },
    ]);
  });

  it.each([
    ['anthropic-messages', 'anthropic-messages'],
    ['openai-completions', 'openai-completions'],
    ['openai-responses', 'openai-responses'],
  ] as const)(
    'uses the per-model %s override before the provider default',
    (piApi, expectedApi) => {
      const { providers } = buildPiNativeProvidersFromConfigs(
        [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            auth: { method: 'none' },
            runtimes: {
              pi: piRuntime({
                wireProtocol: 'openai-chat',
                models: [
                  {
                    id: 'deepseek-v4-pro',
                    name: 'DeepSeek V4 Pro',
                    piApi,
                  },
                ],
              }),
            },
          },
        ],
        () => null,
      );

      expect(providers[0]?.api).toBe('openai-completions');
      expect(providers[0]?.models[0]).toMatchObject({
        id: 'deepseek-v4-pro',
        api: expectedApi,
      });
    },
  );

  it('keeps a per-model endpoint paired with its protocol override', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'opencode-go',
          name: 'OpenCode Go',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              baseUrl: 'https://opencode.ai/zen/go/v1',
              wireProtocol: 'openai-chat',
              models: [
                {
                  id: 'minimax-m3',
                  name: 'MiniMax M3',
                  piApi: 'anthropic-messages',
                  route: {
                    baseUrl: 'https://opencode.ai/zen/go',
                    wireProtocol: 'anthropic-messages',
                  },
                },
              ],
            }),
          },
        },
      ],
      () => null,
    );

    expect(providers[0]).toMatchObject({
      baseUrl: 'https://opencode.ai/zen/go/v1',
      api: 'openai-completions',
      models: [
        {
          id: 'minimax-m3',
          api: 'anthropic-messages',
          baseUrl: 'https://opencode.ai/zen/go',
        },
      ],
    });
  });

  it.each([
    ['openai-chat', 'openai-completions'],
    ['anthropic-messages', 'anthropic-messages'],
  ] as const)(
    'uses the saved %s provider default when the model inherits it',
    (wireProtocol, expectedApi) => {
      const { providers } = buildPiNativeProvidersFromConfigs(
        [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            auth: { method: 'none' },
            runtimes: {
              pi: piRuntime({
                wireProtocol,
                models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
              }),
            },
          },
        ],
        () => null,
      );

      expect(providers[0]?.api).toBe(expectedApi);
      expect(providers[0]?.models[0]?.api).toBeUndefined();
    },
  );

  it('maps an explicit Responses reasoning capability and supported efforts into Pi', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'reasoning',
          name: 'Reasoning',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              wireProtocol: 'openai-responses',
              models: [
                {
                  id: 'reasoner',
                  name: 'Reasoner',
                  reasoning: true,
                  reasoningEfforts: ['low', 'high', 'xhigh'],
                },
                { id: 'legacy', name: 'Legacy' },
              ],
            }),
          },
        },
      ],
      () => null,
    );

    expect(providers[0].models).toEqual([
      {
        id: 'reasoner',
        name: 'Reasoner',
        contextWindow: undefined,
        reasoning: true,
        thinkingLevelMap: {
          minimal: null,
          low: 'low',
          medium: null,
          high: 'high',
          xhigh: 'xhigh',
          max: null,
        },
      },
      { id: 'legacy', name: 'Legacy', contextWindow: undefined },
    ]);
  });

  it.each([
    ['deepseek-v4-pro', 'DeepSeek V4 Pro', false],
    ['kimi-k3', 'Kimi K3', true],
  ] as const)('maps %s exact reasoning levels and image capability into Pi', (id, name, visual) => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'cn-provider',
          name: 'CN Provider',
          auth: { method: 'none' },
          runtimes: {
            pi: piRuntime({
              models: [
                {
                  id,
                  name,
                  ...(visual ? { supportsImageInput: true } : {}),
                  reasoning: true,
                  reasoningEfforts: ['low', 'high', 'max'],
                },
              ],
            }),
          },
        },
      ],
      () => null,
    );
    expect(providers[0].models[0]).toEqual({
      id,
      name,
      contextWindow: id === 'deepseek-v4-pro' ? 1_000_000 : undefined,
      ...(id === 'deepseek-v4-pro' ? { maxTokens: 384_000, input: ['text'] } : {}),
      ...(visual ? { input: ['text', 'image'] } : {}),
      reasoning: true,
      thinkingLevelMap: {
        minimal: null,
        low: 'low',
        medium: null,
        high: 'high',
        xhigh: null,
        max: 'max',
      },
      compat: id === 'deepseek-v4-pro' ? {
        supportsDeveloperRole: false, supportsStore: false,
        maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true,
        supportsStrictMode: true, supportsMidConvoSystemMessages: true,
      } : { supportsDeveloperRole: false },
    });
  });

  it('keeps the DeepSeek thinking dialect on the official host and drops it elsewhere (#9808)', () => {
    const model = {
      id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', reasoning: true,
      reasoningEfforts: ['low', 'high', 'max'] as Array<'low' | 'high' | 'max'>,
    };
    const build = (baseUrl: string) => buildPiNativeProvidersFromConfigs([
      {
        id: 'deepseek-route', name: 'DeepSeek route', auth: { method: 'apiKey' },
        runtimes: { pi: piRuntime({ baseUrl, wireProtocol: 'openai-chat', models: [model] }) },
      },
    ], () => 'secret');
    expect(build('https://api.deepseek.com').providers[0]?.models[0]?.compat)
      .toMatchObject({ thinkingFormat: 'deepseek', maxTokensField: 'max_tokens' });
    expect(build('https://api.deepseek.com/v1').providers[0]?.models[0]?.compat)
      .toMatchObject({ thinkingFormat: 'deepseek' });
    const custom = build('https://developer.amd.example/v1').providers[0]?.models[0]?.compat;
    expect(custom).toMatchObject({ maxTokensField: 'max_tokens', supportsDeveloperRole: false });
    expect(custom).not.toHaveProperty('thinkingFormat');
  });

  it.each([
    ['explicit name wins over the catalog', true, '·', true],
    ['an unnamed preset row still takes the catalog name', false, '路', true],
    ['a model missing from the catalog keeps the configured name', true, '·', false],
  ])('%s', (_label, nameExplicit, expected, catalogHasRow) => {
    const explicit = 'DeepSeek V4.1 Flash 1017 · OpenCode Go';
    const catalogName = 'DeepSeek V4.1 Flash 1017 路 OpenCode Go';
    const config = {
      id: 'magpie-local', name: 'Magpie', auth: { method: 'apiKey' as const },
      runtimes: { pi: piRuntime({
        baseUrl: 'http://127.0.0.1:3425/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'opencode-go/deepseek-v4.1-flash', name: explicit,
          ...(nameExplicit ? { nameExplicit: true as const } : {}) }],
      }) },
    };
    const projected = buildUserProvider(config as never, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const catalog: Catalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, projected]
        .filter(provider => catalogHasRow || provider.id !== 'magpie-local')
        .map(provider =>
          provider.id !== 'magpie-local' ? provider : {
            ...provider,
            models: { ...provider.models, pi: (provider.models.pi ?? []).map(model =>
              model.id !== 'opencode-go/deepseek-v4.1-flash' ? model : { ...model, name: catalogName }) },
          }),
    } as Catalog;

    const name = buildPiNativeProvidersFromConfigs([config], () => 'k', undefined, undefined, catalog)
      .providers[0]?.models[0]?.name;
    expect(name).toContain(expected);
    if (nameExplicit) expect(name).toBe(explicit);
  });
});


describe('server metadata reaches every native Pi transport', () => {
  it('turns the API sync artifact into a native Pi model without an SDK model entry', async () => {
    const { buildXaiSyncCandidate, inspectXaiImport } = await import('../../../../../../tools/model-catalog/xai-sync.js');
    const candidate = buildXaiSyncCandidate(BUNDLED_CATALOG, { data: [{
      id: 'grok-future-api-fixture', name: 'Future model', api_backend: 'responses',
      context_window: 600_000, max_completion_tokens: 80_000,
      reasoning_efforts: ['high', 'low'], reasoning_effort: 'high',
    }] }, { models: [{ id: 'grok-future-api-fixture', input_modalities: ['text'], output_modalities: ['text'],
      prompt_text_token_price: 20_000, completion_text_token_price: 60_000,
    }] }, '2026-09-24T12:00:00.000Z');
    inspectXaiImport(candidate);
    try {
      const result = buildPiSubscriptionNativeProviders(getActiveCatalog(), 'http://127.0.0.1:4567',
        new Map([['xai', new Map()]]));
      expect(result.providers.find(p => p.id === 'xai')!.models.find(m => m.id === 'grok-future-api-fixture'))
        .toMatchObject({ wireId: 'grok-future-api-fixture', api: 'openai-responses',
          contextWindow: 600_000, maxTokens: 80_000, input: ['text'], reasoning: true,
          thinkingLevelMap: { low: 'low', high: 'high', medium: null } });
    } finally {
      setXaiDiscoveredModels(null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it.each(['discovery', 'user-addition'] as const)('carries a new Grok model from %s into local and SSH Pi routes', async (source) => {
    setActiveCatalog(BUNDLED_CATALOG);
    const addition = {
      id: 'xai/grok-4.7', name: 'Grok 4.7', contextWindow: 500_000,
      maxOutput: 64_000, efforts: ['low', 'high', 'xhigh'] as const, defaultEffort: 'high' as const,
    };
    if (source === 'discovery') setXaiDiscoveredModels([{ ...addition, efforts: [...addition.efforts] }]);
    else {
      const { id, ...base } = addition;
      const parsed = sanitizeModelCatalogOverrides({ additions: { [`xai:${id}`]: { agents: ['pi'], base } } });
      expect(parsed.invalid).toEqual([]);
      setLocalCatalogOverrides(parsed.overrides);
    }
    try {
      const catalog = getActiveCatalog();
      const result = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567',
        new Map([['xai', new Map()]]));
      expect(result.providers.find(p => p.id === 'xai')!.models.find(m => m.id === 'grok-4.7'))
        .toMatchObject({ wireId: 'grok-4.7', api: 'openai-responses',
          contextWindow: 500_000, maxTokens: 64_000, reasoning: true,
          thinkingLevelMap: { high: 'high', xhigh: 'xhigh', medium: null },
        });
      const remote = await buildXaiPiNativeProvider('xai/grok-4.7', false, true);
      expect(remote.providers[0]?.models.find(m => m.id === 'xai/grok-4.7'))
        .toMatchObject({ wireId: 'grok-4.7', api: 'openai-responses', reasoning: true,
          contextWindow: 500_000, maxTokens: 64_000,
          thinkingLevelMap: { high: 'high', xhigh: 'xhigh', medium: null },
        });
      expect(remote.providers[0]?.hostProxyForward).toBeDefined();
    } finally {
      setXaiDiscoveredModels(null);
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it.each([
    ['openai', 'openai-codex', 'chatgpt/gpt-fixture', 'gpt-fixture', 'openai-responses', 'openai-codex-responses'],
    ['xai', 'xai', 'grok-fixture', 'grok-fixture', 'openai-responses', 'openai-responses'],
  ] as const)('materializes %s declarations with and without a native SDK entry',
    (providerId, nativeId, id, wireId, piApi, api) => {
      const catalog = structuredClone(BUNDLED_CATALOG);
      catalog.providers.find(p => p.id === providerId)!.models.pi = [{
        id, name: 'Server name', contextWindow: 123456, maxOutput: 12345,
        efforts: ['low'], defaultEffort: 'low', supportsImageInput: false, piApi,
        cost: { input: 7, output: 8, cacheRead: 1 },
      }];
      for (const known of [false, true]) {
        const native = piBundledModel(wireId, api, {
          name: 'Old SDK name', contextWindow: 99999, maxTokens: 9999,
          input: ['text', 'image'], thinkingLevelMap: { low: 'medium' },
          compat: { supportsStrictTools: true },
        });
        const result = buildPiSubscriptionNativeProviders(catalog, 'http://127.0.0.1:4567',
          new Map([[nativeId, new Map(known ? [[wireId, native]] : [])]]));
        const model = result.providers.find(p => p.id === nativeId)!.models[0]!;
        expect(model).toMatchObject({ id, wireId, api, name: 'Server name',
          contextWindow: 123456, maxTokens: 12345, input: ['text'], reasoning: true,
          thinkingLevelMap: { low: known ? 'medium' : 'low', high: null },
          cost: { input: 7, output: 8, cacheRead: 1 },
        });
        if (known) expect(model.compat).toEqual(native.compat);
      }
    });
});


it.each([true, false, undefined])('preserves configured image input %s against a same-id built-in catalog', (supportsImageInput) => {
  const cfg: Cfg = { id: 'xai', name: 'My gateway', runtimes: { pi: piRuntime({
    baseUrl: 'https://user.example/v1', catalogPresetId: 'xai',
    models: [{ id: 'same-model', supportsImageInput }],
  }) } };
  const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [{ ...BUNDLED_CATALOG.providers[0]!,
    id: 'xai', models: { pi: [{ id: 'same-model', name: 'Builtin', contextWindow: 123456,
      efforts: [], defaultEffort: null, supportsImageInput: supportsImageInput === undefined ? true : !supportsImageInput,
    }] } }] };
  const launch = () => buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, catalog)
    .providers[0]!.models[0]!;
  expect(launch().input).toEqual(supportsImageInput === false ? ['text'] : ['text', 'image']);
  catalog.providers.push({ ...catalog.providers[0]!, id: 'custom:xai', source: 'user', models: { pi: [{
    ...catalog.providers[0]!.models.pi![0]!, supportsImageInput: supportsImageInput === false,
  }] } });
  expect(launch().input).toEqual(supportsImageInput === false ? ['text', 'image'] : ['text']);
});

it('uses the resolved BYOM catalog without borrowing its route or credentials', () => {
  const cfg: Cfg = { id: 'my-api', name: 'My API', auth: { method: 'apiKey' },
    runtimes: { pi: piRuntime({ baseUrl: 'https://user.example/v1', models: [{ id: 'same-model' }] }) } };
  const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [{ ...BUNDLED_CATALOG.providers[0]!,
    id: cfg.id, models: { pi: [{ id: 'same-model', name: 'Resolved name', contextWindow: 123456,
      maxOutput: 12345, efforts: ['low'], defaultEffort: 'low', supportsImageInput: true,
      cost: { input: 5, output: 6 }, route: { baseUrl: 'https://must-not-use.example', wireProtocol: 'openai-responses' },
    }] } }] };
  const result = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, catalog);
  expect(result.providers[0]).toMatchObject({ baseUrl: 'https://user.example/v1', api: 'openai-completions',
    models: [expect.objectContaining({ name: 'Resolved name', contextWindow: 123456, maxTokens: 12345,
      reasoning: true, input: ['text', 'image'], cost: { input: 5, output: 6, cacheRead: 0, cacheWrite: 0 } })] });
  expect(result.providers[0]!.models[0]!.baseUrl).toBeUndefined();
  expect(result.env[result.providers[0]!.apiKeyEnvVar!]).toBe('fixture-key');
});

it.each(['field', 'model'] as const)('inherits a text-only default when the user projection lacks the %s', (missing) => {
  const cfg: Cfg = { id: 'xai', name: 'My gateway', runtimes: { pi: piRuntime({
    baseUrl: 'https://user.example/v1', catalogPresetId: 'xai', models: [{ id: 'same-model' }],
  }) } };
  const model = { id: 'same-model', name: 'Builtin', contextWindow: 123456,
    efforts: [], defaultEffort: null };
  const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [
    { ...BUNDLED_CATALOG.providers[0]!, id: 'xai',
      models: { pi: [{ ...model, supportsImageInput: false }] } },
    { ...BUNDLED_CATALOG.providers[0]!, id: 'custom:xai', source: 'user',
      models: { pi: missing === 'model' ? [] : [model] } },
  ] };
  const result = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, catalog);
  expect(result.providers[0]!.models[0]!.input).toEqual(['text']);
});

it.each([false, true, undefined])('projects a scoped Pi Chat store override %s without changing routes', supportsStore => {
  const cfg = { id: 'store-fixture', name: 'Gateway', runtimes: { pi: {
    baseUrl: 'https://gateway.example/v1', wireProtocol: 'openai-chat' as const,
    models: [{ id: 'gemini-4-hydrogen', name: 'Gemini' }, { id: 'other', name: 'Other' },
      { id: 'responses', name: 'Responses', api: 'openai-responses' as const }],
  } } };
  setActiveCatalog(BUNDLED_CATALOG);
  setCustomProviderConfigs([cfg]);
  const patches = supportsStore === undefined ? {} : Object.fromEntries(
    ['gemini-4-hydrogen', 'responses'].map(id => [`store-fixture:${id}`, { perAgent: { pi: { supportsStore } } }]),
  );
  const parsed = sanitizeModelCatalogOverrides({ patches });
  expect(parsed.invalid).toEqual([]);
  setLocalCatalogOverrides(parsed.overrides);
  try {
    const result = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, getActiveCatalog());
    expect(result.providers[0].baseUrl).toBe(cfg.runtimes.pi.baseUrl);
    expect(result.providers[0].api).toBe('openai-completions');
    expect(result.providers[0].models[0].compat).toEqual({ supportsDeveloperRole: false,
      ...(supportsStore !== undefined ? { supportsStore } : {}) });
    expect(result.providers[0].models[1].compat).toEqual({ supportsDeveloperRole: false });
    expect(result.providers[0].models[2].compat).toBeUndefined();
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    const reset = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, getActiveCatalog());
    expect(reset.providers[0].models[0].compat).toEqual({ supportsDeveloperRole: false });
  } finally { setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES); setCustomProviders([]); }
});

it.each([{ base: { supportsStore: false } }, { perAgent: { codex: { supportsStore: false } } },
  { perAgent: { pi: { supportsStore: 'false' } } }])('rejects store overrides outside the Pi capability contract: %j', patch => {
  const parsed = sanitizeModelCatalogOverrides({ patches: { 'custom%3Astore-fixture:model': patch } });
  expect(parsed.invalid).toEqual(['patches:custom%3Astore-fixture:model']);
  expect(parsed.overrides.patches).toEqual({});
});

it.each([64, null, undefined] as const)('projects the persisted Chat ID limit %s only to its configured model', maxToolCallIdLength => {
  const cfg = { id: 'id-limit-fixture', name: 'Gateway', runtimes: { pi: {
    baseUrl: 'https://gateway.example/v1', wireProtocol: 'openai-chat' as const,
    models: [{ id: 'production-chat', name: 'Chat' }, { id: 'production-flash', name: 'Flash' },
      { id: 'responses', name: 'Responses', api: 'openai-responses' as const }],
  } } };
  setActiveCatalog(BUNDLED_CATALOG);
  setCustomProviderConfigs([cfg]);
  const patches = maxToolCallIdLength === undefined ? {} : Object.fromEntries(
    ['production-chat', 'responses'].map(id => [`id-limit-fixture:${id}`, { perAgent: { pi: { maxToolCallIdLength } } }]),
  );
  const parsed = sanitizeModelCatalogOverrides({ patches });
  expect(parsed.invalid).toEqual([]);
  setLocalCatalogOverrides(parsed.overrides);
  try {
    const result = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, getActiveCatalog());
    expect(result.providers[0].models[0].compat?.maxToolCallIdLength).toBe(maxToolCallIdLength);
    expect(result.providers[0].models[1].compat?.maxToolCallIdLength).toBeUndefined();
    expect(result.providers[0].models[2].compat?.maxToolCallIdLength).toBeUndefined();
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    const reset = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, getActiveCatalog());
    expect(reset.providers[0].models[0].compat?.maxToolCallIdLength).toBeUndefined();
  } finally { setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES); setCustomProviders([]); }
});

it.each([
  ['https://api.openai.com/v1', 64],
  ['https://api.openai.com/v1/', 64],
  ['https://api.openai.com.example/v1', undefined],
  ['https://gateway.example/v1', undefined],
] as const)('declares the official Chat ID constraint only for %s', (baseUrl, expected) => {
  const { providers } = buildPiNativeProvidersFromConfigs([{ id: 'official-id-limit', name: 'Chat', runtimes: { pi: {
    baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'deployment-alias' }],
  } } }], () => 'fixture-key');
  expect(providers[0].models[0].compat?.maxToolCallIdLength).toBe(expected);
});

it.each([{ base: { maxToolCallIdLength: 64 } }, { perAgent: { codex: { maxToolCallIdLength: 64 } } },
  { perAgent: { pi: { maxToolCallIdLength: '64' } } }, { perAgent: { pi: { maxToolCallIdLength: 63 } } }])(
  'rejects invalid Chat ID capability scopes and values: %j', patch => {
    expect(sanitizeModelCatalogOverrides({ patches: { 'id-limit-fixture:model': patch } }).invalid)
      .toEqual(['patches:id-limit-fixture:model']);
  },
);

it.each([true, false])('keeps local image override %s above the custom connection form', (supportsImageInput) => {
  const cfg = { id: 'xai', name: 'My gateway', runtimes: { pi: {
    baseUrl: 'https://user.example/v1', wireProtocol: 'openai-chat' as const,
    models: [{ id: 'same-model', name: 'My model', supportsImageInput: !supportsImageInput }],
  } } };
  setActiveCatalog(BUNDLED_CATALOG);
  setCustomProviderConfigs([cfg]);
  const parsed = sanitizeModelCatalogOverrides({ patches: {
    'custom%3Axai:same-model': { perAgent: { pi: { supportsImageInput } } },
  } });
  setLocalCatalogOverrides(parsed.overrides);
  try {
    const result = buildPiNativeProvidersFromConfigs([cfg], () => 'fixture-key', undefined, undefined, getActiveCatalog());
    expect(result.providers[0]?.models[0]?.input).toEqual(supportsImageInput ? ['text', 'image'] : ['text']);
  } finally {
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    setCustomProviders([]);
  }
});

it.each([
  ['opencode', 'tinsel-alpha-free', 'openai-responses', 'https://opencode.ai/inference/openai/v1'],
  ['opencode', 'amazon-ergo-1.0', 'openai-completions', 'https://opencode.ai/inference/openai/v1'],
  ['opencode-go', 'subq-savant-1.4-free', 'openai-responses', 'https://opencode.ai/inference/go/openai/v1'],
  ['opencode-go', 'glm-5.4', 'openai-completions', 'https://opencode.ai/inference/go/openai/v1'],
] as const)('launches saved %s model %s on its declared endpoint', (presetId, modelId, api, baseUrl) => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === presetId)!;
  const candidate = preset.runtimes.pi!.models.find(model => model.id === modelId)!;
  const config: Parameters<typeof buildUserProvider>[0] = JSON.parse(JSON.stringify({
    id: 'saved-opencode', name: preset.name, runtimes: { pi: presetConnectionRuntime(preset, 'pi', [candidate]) },
  }));
  const olderPreset = structuredClone(preset);
  olderPreset.runtimes.pi!.models = olderPreset.runtimes.pi!.models.filter(model => model.id !== modelId);
  const presets = [olderPreset];
  const modelRegistry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
  modelRegistry.interfaceProfiles = modelRegistry.interfaceProfiles?.filter(
    profile => !(profile.providerId === presetId && profile.modelIds?.includes(modelId)),
  );
  modelRegistry.models.push({
    id: modelId, name: candidate.name, status: 'active',
    routes: [{ providerId: presetId, modelId, agents: ['claude-code', 'codex'] }],
  });
  const launch = () => buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined, {
    ...BUNDLED_CATALOG, modelRegistry, providers: [buildUserProvider(config, { presets, modelRegistry })],
  }).providers;

  expect(launch()[0]?.models[0]).toMatchObject({ id: modelId, api, baseUrl });

  config.runtimes.pi!.baseUrl = 'https://custom.example/v1';
  const custom = launch()[0];
  expect(custom?.models[0]?.baseUrl ?? custom?.baseUrl).toBe('https://custom.example/v1');

  config.runtimes.pi!.baseUrl = preset.runtimes.pi!.baseUrl;
  modelRegistry.interfaceProfiles!.push({
    id: 'retired-opencode-interface', providerId: presetId, api: candidate.api!,
    inputBaseUrls: [config.runtimes.pi!.baseUrl], baseUrl, modelIds: [modelId], retired: true,
  });
  expect(launch().flatMap(provider => provider.models)).not.toContainEqual(expect.objectContaining({ id: modelId }));
});

it('keeps mixed OpenCode protocols and image inputs in the native Pi launch', () => {
  const { providers } = buildPiNativeProvidersFromConfigs([{
    id: 'custom-opencode', name: 'OpenCode', runtimes: { pi: {
      baseUrl: 'https://opencode.ai/zen/v1', wireProtocol: 'openai-chat',
      models: ['gpt-6-astra', 'gemini-3.8-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']
        .map(id => ({ id, name: id })),
    } },
  }], () => 'test-key');
  expect(providers).toHaveLength(1);
  expect(providers[0]?.models[0]).toMatchObject({ api: 'openai-responses', input: ['text', 'image'] });
  expect(providers[0]?.models[1]).toMatchObject({ api: 'google-generative-ai', input: ['text', 'image'] });
  expect(providers[0]?.models[2]).toMatchObject({ input: ['text'] });
  expect(providers[0]?.models[3]).toMatchObject({ input: ['text', 'image'] });
});

it('launches ID-only Copilot Carbon with the shared IDE Chat configuration', () => {
  const { providers } = buildPiNativeProvidersFromConfigs([{
    id: 'copilot-carbon', name: 'Copilot', auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! }, runtimes: { pi: {
      baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'anthropic-messages',
      catalogPresetId: 'github-copilot', models: [{ id: 'gemini-4-carbon', name: 'Carbon' }],
    } },
  }], () => null, undefined, undefined, undefined, 'http://127.0.0.1:12345');
  expect(providers).toHaveLength(1);
  expect(providers[0].api).toBe('anthropic-messages');
  expect(providers[0].models[0]).toMatchObject({
    id: 'gemini-4-carbon', api: 'openai-completions',
    headers: { 'Copilot-Integration-Id': 'vscode-chat', 'Editor-Version': expect.any(String),
      'Editor-Plugin-Version': expect.any(String), 'User-Agent': expect.any(String) },
    compat: { supportsStrictMode: true, supportsStore: false,
      supportsDeveloperRole: false, supportsReasoningEffort: true },
  });
  expect(providers[0].adapterProvider).toBe('github-copilot');
});

it('launches Copilot Astra with Responses while preserving other model APIs', () => {
  const { providers } = buildPiNativeProvidersFromConfigs([{
    id: 'copilot-regression', name: 'Copilot', runtimes: { pi: {
      baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'openai-chat',
      models: ['gpt-6-astra', 'gpt-5.5', 'kimi-k3'].map(id => ({ id, name: id })),
    } },
  }], () => 'fixture-credential');
  expect(providers).toHaveLength(1);
  expect(providers[0].models.map(model => model.api ?? providers[0].api)).toEqual([
    'openai-responses', 'openai-responses', 'openai-completions',
  ]);
  expect(providers[0].models[0].baseUrl ?? providers[0].baseUrl).toBe('https://api.individual.githubcopilot.com');
  expect(providers[0].models[0]).toMatchObject({
    thinkingLevelMap: { off: null, minimal: null, low: 'low', xhigh: 'xhigh', max: 'max' },
    compat: { supportsOpenAIGrammarTools: true },
  });
  expect(providers[0].models[0].compat).not.toHaveProperty('supportsReasoningEffort');
});

it('carries every unambiguous portable catalog model into the Pi descriptor', () => {
  let checked = 0;
  for (const rows of Object.values(PROVIDER_MODEL_CATALOG.providers)) {
    for (const row of rows) {
      const api = row.execution.pi.api;
      if (api !== 'anthropic-messages' && api !== 'openai-responses' &&
          api !== 'openai-completions' && api !== 'google-generative-ai') continue;
      if (providerModelRecord(row.id, row.upstream, api) !== row) continue;
      const { providers } = buildPiNativeProvidersFromConfigs([{
        id: 'catalog-audit', name: 'Catalog audit', runtimes: { pi: {
          baseUrl: row.upstream, wireProtocol: 'openai-chat',
          models: [{ id: row.id, name: row.name, piApi: api }],
        } },
      }], () => 'test-key');
      expect(providers[0]?.models[0], `${row.upstream} ${row.id}`).toMatchObject({
        api, input: (row.modalities?.input ?? ['text']).filter(value => value === 'text' || value === 'image'),
        contextWindow: row.contextWindow,
      });
      expect(providers[0]?.models[0].maxTokens).toBe(row.maxOutput);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(1000);
});


it('launches a new Azure deployment with the bound connection API and configured context', () => {
  const preset = BUNDLED_CATALOG.presets!.find(preset => preset.id === 'azure-openai-responses')!;
  const config = { id: 'azure-deployment-test', name: 'Azure', runtimes: { pi: {
    ...preset.runtimes.pi!, baseUrl: 'https://my-resource.openai.azure.com/openai/v1', catalogPresetId: preset.id,
    models: [{ id: 'deployment-new', name: 'Deployment', contextWindow: 64000 }],
  } } };
  const provider = buildUserProvider(config, { presets: BUNDLED_CATALOG.presets });
  const result = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [provider] });
  expect(result.providers[0]?.models[0]).toMatchObject({ id: 'deployment-new', api: 'azure-openai-responses', contextWindow: 64000 });
});

it('serializes mixed-protocol enterprise models with their own gateway base URLs', async () => {
  const { buildByokProvider, byokNativeConfigs } = await import('../../model-access/byokProvider.js');
  const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const;
  const provider = buildByokProvider({ provider: {
    id: 'byok-mixed', name: 'Enterprise', connectionRevision: 1,
    models: protocols.map((protocol) => ({ id: `byok-mixed/${protocol}`, name: protocol, agents: ['pi'], currency: 'CNY', contextWindow: 128000,
      perAgent: { pi: { wireProtocol: protocol } } })),
  }, credential: { providerId: 'byok-mixed', connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.example/gateway/v1/', apiKey: 'test-only' } });
  const result = buildPiNativeProvidersFromConfigs(byokNativeConfigs([provider]), () => 'test-only');
  expect(result.providers).toHaveLength(1);
  for (const [index, api] of protocols.entries()) {
    const model = result.providers[0]!.models![index]!;
    expect(model.api).toBe(api);
    expect(model.baseUrl ?? result.providers[0]!.baseUrl).toBe(
      api === 'anthropic-messages' ? 'https://gateway.example/gateway' : 'https://gateway.example/gateway/v1',
    );
  }
});

describe('Anthropic compat per-link pruning (#4982)', () => {
  const probedClaude = (id: string): PiBundledModelInfo => ({
    ...piBundledModel(id, 'anthropic-messages'),
    compat: {
      forceAdaptiveThinking: true,
      supportsStrictTools: true,
      supportsMidConvoToolChanges: true,
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
    },
  });

  it('Pi gets no Claude subscription link, so probed Anthropic compat is never projected as one', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    const bundled = probedClaude('claude-opus-5');
    const { providers } = buildPiSubscriptionNativeProviders(
      catalog,
      'http://127.0.0.1:4567/',
      new Map([['anthropic', new Map([['claude-opus-5', bundled]])]]),
    );
    expect(providers.find((provider) => provider.id === 'anthropic')).toBeUndefined();
    expect(bundled.compat).toMatchObject({ supportsMidConvoToolChanges: true, supportsMidConvoEffort: true });
  });

  it('gateway link drops strict tools and MidConvo flags and never touches non-Anthropic APIs', () => {
    expect(pruneAnthropicCompatForGateway({
      forceAdaptiveThinking: true,
      supportsStrictTools: true,
      supportsMidConvoToolChanges: true,
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
    })).toEqual({ forceAdaptiveThinking: true, supportsMidConvoSystemMessages: true });
    const plain = { forceAdaptiveThinking: true };
    expect(pruneAnthropicCompatForGateway(plain)).toBe(plain);
    expect(pruneAnthropicCompatForGateway(undefined)).toBeUndefined();
    setXdGatewayModels([{ id: 'moonshot/kimi-k3', agents: ['pi'] }]);
    expect(resolvePiCindyGatewayModelSpec('xd', 'moonshot/kimi-k3')?.compat).toMatchObject({ thinkingFormat: 'openai' });
  });
});


it('carries Sub2API capacity, images, efforts and Fast from discovery into native Pi launch', () => {
  const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ models: [{
    slug: 'private-model', context_window: 272000, max_context_window: 1050000,
    input_modalities: ['text', 'image'], service_tiers: [{ id: 'priority' }],
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }],
  }] })!);
  const config = { id: 'sub2api-test', name: 'Sub2API', runtimes: { pi: {
    baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses' as const, models,
  } } };
  const provider = buildUserProvider(config);
  const result = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [provider] });
  expect(result.providers[0]?.models[0]).toMatchObject({ id: 'private-model',
    contextWindow: 272000, input: ['text', 'image'], supportsFastMode: true, reasoning: true,
    thinkingLevelMap: { high: 'high', max: 'max' } });
});


it('materializes a future GPT generation with inherited parameters in native Pi', () => {
  const config = { id: 'future-sub2api', name: 'Sub2API', runtimes: { pi: {
    baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses' as const,
    models: mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [{ id: 'gpt-9-sol' }] })!),
  } } };
  const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const result = buildPiNativeProvidersFromConfigs([config], () => 'fixture-key', undefined, undefined,
    { ...BUNDLED_CATALOG, providers: [provider] });
  expect(result.providers[0]).toMatchObject({ id: 'future-sub2api', baseUrl: 'https://relay.example/v1', api: 'openai-responses' });
  expect(result.providers[0]?.models[0]).toMatchObject({ id: 'gpt-9-sol',
    contextWindow: 272000, maxTokens: 128000, input: ['text', 'image'], reasoning: true,
    thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' } });
  expect(result.providers[0]?.models[0]?.cost).toBeUndefined();
});


it.each([
  ['cloudflare-ai-gateway', true],
  ['cloudflare-ai-gateway', false],
  ['github-copilot', true],
  ['github-copilot', false],
] as const)('keeps the %s adapter for future generations (preset=%s)', (adapter, withPreset) => {
  const row = PROVIDER_MODEL_CATALOG.providers[adapter].find(model => model.id === 'claude-opus-5')!;
  const baseUrl = row.upstream.replace('{CLOUDFLARE_ACCOUNT_ID}', 'fixture-account')
    .replace('{CLOUDFLARE_GATEWAY_ID}', 'fixture-gateway');
  const readKey = vi.fn(() => 'current-connection-key');
  const result = buildPiNativeProvidersFromConfigs([{ id: 'independent-connection', name: 'Independent',
    auth: { method: 'apiKey' }, runtimes: { pi: { baseUrl, wireProtocol: 'anthropic-messages',
      ...(withPreset ? { catalogPresetId: adapter } : {}),
      models: [{ id: 'claude-opus-9', api: 'anthropic-messages' }],
    } } }], readKey);
  expect(result.providers[0]).toMatchObject({ id: 'independent-connection', adapterProvider: adapter,
    baseUrl, models: [{ id: 'claude-opus-9' }] });
  expect(readKey).toHaveBeenCalledExactlyOnceWith('independent-connection', 'pi');
  expect(Object.values(result.env)).toEqual(['current-connection-key']);
  expect(JSON.stringify(result.providers)).not.toContain('current-connection-key');
});

it('does not borrow a provider adapter for a future generation on an unrelated relay', () => {
  const result = buildPiNativeProvidersFromConfigs([{ id: 'unrelated-relay', name: 'Relay',
    runtimes: { pi: { baseUrl: 'https://relay.example/v1', wireProtocol: 'anthropic-messages',
      models: [{ id: 'claude-opus-9' }] } } }], () => 'fixture-key');
  expect(result.providers[0]?.models[0].id).toBe('claude-opus-9');
  expect(result.providers[0]?.adapterProvider).toBeUndefined();
  expect(result.providers[0]?.models[0].compat).not.toHaveProperty('supportsMidConvoEffort');
  expect(result.providers[0]?.models[0].compat).toMatchObject({ forceAdaptiveThinking: true });
});

it.each([
  { id: 'claude-opus-5', baseUrl: 'https://relay.example', catalogPresetId: 'anthropic-api', enabled: false },
  { id: 'claude-opus-5-5', baseUrl: 'https://relay.example', catalogPresetId: 'anthropic-api', enabled: false },
  { id: 'claude-opus-5', baseUrl: 'https://api.anthropic.com/v1', enabled: true },
  { id: 'claude-opus-5-5', baseUrl: 'https://api.anthropic.com/v1', enabled: true },
])('uses the effective Anthropic endpoint for $id at $baseUrl', ({ id, baseUrl, catalogPresetId, enabled }) => {
  const result = buildPiNativeProvidersFromConfigs([{ id: 'anthropic-boundary', name: 'Anthropic boundary',
    auth: { method: 'apiKey' }, runtimes: { pi: { baseUrl, catalogPresetId,
      wireProtocol: 'anthropic-messages', models: [{ id, api: 'anthropic-messages' }] } } }], () => 'fixture-key');
  const model = result.providers[0]?.models[0];
  expect(model?.compat).toMatchObject({ forceAdaptiveThinking: true });
  if (enabled) {
    expect(model?.baseUrl).toBe('https://api.anthropic.com');
    expect(model?.compat).toMatchObject({ supportsMidConvoEffort: true });
  } else expect(model?.compat).not.toHaveProperty('supportsMidConvoEffort');
});

describe('discovered Seedance video model maxTokens fallback', () => {
  it('sets maxTokens to 12288 for discovered Volcengine Seedance models without explicit metadata and leaves non-Seedance models unchanged', () => {
    const discovered = parseModelsListResponse({
      data: [
        { id: 'doubao-seedance-2-5-flash-261115' },
        { id: 'doubao-seedance-2-5-260628' },
        { id: 'doubao-1-5-pro-32k' },
      ],
    })!;
    const config = {
      id: 'volcengine-ark-byok',
      name: 'Volcengine Ark',
      runtimes: {
        pi: {
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          wireProtocol: 'openai-chat' as const,
          models: mergeDiscoveredRuntimeModels([], discovered),
        },
      },
    };
    const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const result = buildPiNativeProvidersFromConfigs(
      [config],
      () => 'fixture-key',
      undefined,
      undefined,
      { ...BUNDLED_CATALOG, providers: [provider] },
    );
    const models = result.providers[0]?.models ?? [];
    expect(models.find((m) => m.id === 'doubao-seedance-2-5-flash-261115')?.maxTokens).toBe(12_288);
    expect(models.find((m) => m.id === 'doubao-seedance-2-5-260628')?.maxTokens).toBe(12_288);
    expect(models.find((m) => m.id === 'doubao-1-5-pro-32k')?.maxTokens).toBeUndefined();
  });

  it('prefers explicit catalog or bundled maxTokens over the Seedance fallback and matches wireModelId aliases', () => {
    const config = {
      id: 'volcengine-ark-explicit',
      name: 'Volcengine Ark Explicit',
      runtimes: {
        pi: {
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          wireProtocol: 'openai-chat' as const,
          models: [
            { id: 'doubao-seedance-2-5-flash-261115' },
            { id: 'doubao-seedance-2-5-bundled' },
            {
              id: 'custom-ark-endpoint',
              selectedInterface: {
                profileId: 'volcengine-ark',
                providerId: 'volcengine-ark-explicit',
                revision: '1',
                api: 'openai-completions' as const,
                wireModelId: 'doubao-seedance-2-5-flash-261115',
                route: {
                  wireProtocol: 'openai-chat' as const,
                  baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
                },
                defaults: {},
                compatibility: [],
                preferred: true,
              },
            },
          ],
        },
      },
    };
    const explicitCatalog: Catalog = {
      ...BUNDLED_CATALOG,
      providers: [
        {
          id: 'volcengine-ark-explicit',
          name: 'Volcengine Ark Explicit',
          source: 'user',
          agents: ['pi'],
          auth: { method: 'apiKey' },
          routing: {},
          models: {
            pi: [
              {
                id: 'doubao-seedance-2-5-flash-261115',
                name: 'Seedance Explicit',
                contextWindow: 32_768,
                maxOutput: 8_192,
                efforts: [],
                defaultEffort: null,
              },
            ],
          },
        },
      ],
    };
    const bundledMap = new Map<string, Map<string, PiBundledModelInfo>>([
      [
        'volcengine-ark-explicit',
        new Map<string, PiBundledModelInfo>([
          [
            'doubao-seedance-2-5-bundled',
            {
              id: 'doubao-seedance-2-5-bundled',
              api: 'openai-completions',
              baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
              name: 'Seedance Bundled',
              reasoning: false,
              input: ['text', 'image'],
              contextWindow: 32_768,
              maxTokens: 16_384,
            },
          ],
        ]),
      ],
    ]);
    const result = buildPiNativeProvidersFromConfigs(
      [config],
      () => 'fixture-key',
      undefined,
      bundledMap,
      explicitCatalog,
    );
    const models = result.providers[0]?.models ?? [];
    expect(models.find((m) => m.id === 'doubao-seedance-2-5-flash-261115')?.maxTokens).toBe(8_192);
    expect(models.find((m) => m.id === 'doubao-seedance-2-5-bundled')?.maxTokens).toBe(16_384);
    expect(models.find((m) => m.id === 'custom-ark-endpoint')?.maxTokens).toBe(12_288);
  });
});

describe('Command Code official endpoint session affinity', () => {
  const preset = BUNDLED_CATALOG.presets!.find((candidate) => candidate.id === 'command-code')!;
  const build = (
    configs: Cfg[],
    bundledModelsByProvider?: Map<string, Map<string, PiBundledModelInfo>>,
  ) => buildPiNativeProvidersFromConfigs([...configs], () => 'fixture-key', undefined, bundledModelsByProvider);

  it('enables affinity for the standard preset Chat connection', () => {
    const model = { id: 'cc-preset-chat-fixture', name: 'Preset Chat Fixture' };
    const runtime = presetConnectionRuntime(preset, 'pi', [model]);
    const { providers } = build([{
      id: 'command-code', name: 'Command Code', auth: { method: 'apiKey' },
      runtimes: { pi: { ...runtime, models: runtime.models ?? [model] } },
    }]);
    expect(providers[0]).toMatchObject({
      baseUrl: 'https://api.commandcode.ai/provider/v1',
      api: 'openai-completions',
    });
    expect(providers[0]!.models[0]!.compat).toEqual({
      supportsDeveloperRole: false,
      sendSessionAffinityHeaders: true,
    });
  });

  it.each([
    ['openai-chat', 'openai-completions', 'https://api.commandcode.ai/provider/v1'],
    ['openai-chat', 'openai-completions', 'https://api.commandcode.ai/provider'],
    ['anthropic-messages', 'anthropic-messages', 'https://api.commandcode.ai/provider'],
    ['anthropic-messages', 'anthropic-messages', 'https://api.commandcode.ai/provider/v1'],
  ] as const)(
    'enables affinity for a manual official endpoint (%s / %s / %s)',
    (wireProtocol, api, baseUrl) => {
      const { providers } = build([{
        id: 'manual-command-code', name: 'Manual endpoint', auth: { method: 'apiKey' },
        runtimes: { pi: piRuntime({
          baseUrl, wireProtocol,
          models: [{ id: 'cc-manual-fixture', name: 'Manual Fixture' }],
        }) },
      }]);
      const model = providers[0]!.models[0]!;
      expect(providers[0]!.api).toBe(api);
      expect(model.api ?? providers[0]!.api).toBe(api);
      expect(model.compat).toMatchObject({ sendSessionAffinityHeaders: true });
      if (api === 'openai-completions') {
        expect(model.compat).toMatchObject({ supportsDeveloperRole: false });
      }
    },
  );

  it('keeps bundled compat entries when enabling affinity', () => {
    const bundled = new Map([['fixture', new Map([
      ['cc-bundled-fixture', piBundledModel('cc-bundled-fixture', 'openai-completions', {
        baseUrl: 'https://api.commandcode.ai/provider/v1',
        compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'openai' },
      })],
    ])]]);
    const { providers } = build([{
      id: 'manual-command-code-bundled', name: 'Manual bundled', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'cc-bundled-fixture', name: 'Bundled Fixture' }],
      }) },
    }], bundled);
    expect(providers[0]!.models[0]!.compat).toEqual({
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens',
      thinkingFormat: 'openai',
      sendSessionAffinityHeaders: true,
    });
  });

  it('does not enable affinity for Responses on the official endpoint', () => {
    const { providers } = build([{
      id: 'manual-command-code-responses', name: 'Manual Responses', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'cc-responses-fixture', name: 'Responses Fixture' }],
      }) },
    }]);
    expect(providers[0]!.models[0]!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });

  it('does not enable affinity for a Responses model on the official provider', () => {
    const { providers } = build([{
      id: 'manual-command-code-mixed', name: 'Manual mixed', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'cc-model-responses-fixture', name: 'Responses Model', piApi: 'openai-responses' }],
      }) },
    }]);
    expect(providers[0]!.models[0]!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });

  it.each([
    'https://api.commandcode.ai.evil.example/provider/v1',
    'https://sub.api.commandcode.ai/provider/v1',
    'https://api.commandcode.ai@evil.example/provider/v1',
    'https://user:pass@api.commandcode.ai/provider/v1',
    'http://api.commandcode.ai/provider/v1',
    'https://api.commandcode.ai/provider/v2',
    'https://api.commandcode.ai/other/provider/v1',
    'https://api.commandcode.ai/provider/v1?proxy=1',
  ])('does not enable affinity for a non-official endpoint %s', (baseUrl) => {
    const { providers } = build([{
      id: 'command-code', name: 'Command Code', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl, wireProtocol: 'openai-chat',
        models: [{ id: 'cc-spoof-fixture', name: 'Spoof Fixture' }],
      }) },
    }]);
    expect(providers[0]!.models[0]!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });

  it('does not enable affinity from a name or fixed header on a custom endpoint', () => {
    const { providers } = build([{
      id: 'command-code', name: 'Command Code', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://relay.example/provider/v1', wireProtocol: 'openai-chat',
        headers: { 'x-session-affinity': 'fixed-session-id' },
        models: [{ id: 'cc-header-fixture', name: 'Header Fixture' }],
      }) },
    }]);
    expect(providers[0]!.models[0]!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });

  it('does not enable affinity when a custom request path replaces the official path', () => {
    const { providers } = build([{
      id: 'manual-command-code-path', name: 'Manual endpoint', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-chat',
        requestPath: '/custom/chat',
        models: [{ id: 'cc-path-fixture', name: 'Path Fixture' }],
      }) },
    }]);
    expect(providers[0]!.models[0]!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });

  it('uses the final model endpoint override for affinity', () => {
    const { providers } = build([{
      id: 'custom-mixed-endpoints', name: 'Custom endpoints', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-chat',
        models: [
          { id: 'cc-relay-default', name: 'Relay Default' },
          { id: 'cc-relay-official-route', name: 'Official Route',
            route: { baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-chat' } },
          { id: 'cc-relay-official-messages-route', name: 'Official Messages Route',
            api: 'anthropic-messages', piApi: 'anthropic-messages',
            route: { baseUrl: 'https://api.commandcode.ai/provider', wireProtocol: 'anthropic-messages' } },
          { id: 'cc-relay-official-request-path', name: 'Official Request Path Route',
            route: { baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-chat',
              requestPath: '/custom/chat' } },
          { id: 'cc-relay-spoof-route', name: 'Spoof Route',
            route: { baseUrl: 'https://api.commandcode.ai.evil.example/provider/v1', wireProtocol: 'openai-chat' } },
        ],
      }) },
    }]);
    const byId = new Map(providers[0]!.models.map((model) => [model.id, model]));
    expect(byId.get('cc-relay-default')!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
    expect(byId.get('cc-relay-official-route')!.compat).toMatchObject({ sendSessionAffinityHeaders: true });
    expect(byId.get('cc-relay-official-messages-route')!.compat).toEqual({ sendSessionAffinityHeaders: true });
    expect(byId.get('cc-relay-official-request-path')!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
    expect(byId.get('cc-relay-spoof-route')!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });

  it('keeps affinity off for a model that overrides away from the official endpoint', () => {
    const { providers } = build([{
      id: 'manual-command-code-override', name: 'Manual endpoint', auth: { method: 'apiKey' },
      runtimes: { pi: piRuntime({
        baseUrl: 'https://api.commandcode.ai/provider/v1', wireProtocol: 'openai-chat',
        models: [
          { id: 'cc-official-default', name: 'Official Default' },
          { id: 'cc-override-spoof', name: 'Override Spoof',
            route: { baseUrl: 'https://api.commandcode.ai.evil.example/provider/v1', wireProtocol: 'openai-chat' } },
          { id: 'cc-override-other-provider', name: 'Override Other',
            route: { baseUrl: 'https://relay.example/provider/v1', wireProtocol: 'openai-chat' } },
        ],
      }) },
    }]);
    const byId = new Map(providers[0]!.models.map((model) => [model.id, model]));
    expect(byId.get('cc-official-default')!.compat).toMatchObject({ sendSessionAffinityHeaders: true });
    expect(byId.get('cc-override-spoof')!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
    expect(byId.get('cc-override-other-provider')!.compat ?? {}).not.toHaveProperty('sendSessionAffinityHeaders');
  });
});

describe('vLLM preset thinking token budget', () => {
  const vllmConfig = (
    over: Partial<NonNullable<Cfg['runtimes']['pi']>> = {},
    modelOver: Partial<NonNullable<Cfg['runtimes']['pi']>['models'][number]> = {},
  ): Cfg => ({
    id: 'local-vllm', name: 'vLLM', auth: { method: 'none' },
    runtimes: { pi: {
      baseUrl: 'http://127.0.0.1:8000/v1', wireProtocol: 'openai-chat', catalogPresetId: 'vllm',
      models: [{ id: 'vllm-reasoner', name: 'vLLM Reasoner', reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high'], ...modelOver }],
      ...over,
    } },
  });
  const resolve = (
    configs: Cfg[],
    bundledModelsByProvider?: Map<string, Map<string, PiBundledModelInfo>>,
  ) => buildPiNativeProvidersFromConfigs(configs, () => null, undefined, bundledModelsByProvider)
    .providers[0]!.models;

  it('caps vLLM reasoning models with the thinking token budget field while keeping compat and levels', () => {
    const [spec] = resolve([vllmConfig()]);
    expect(spec!.reasoning).toBe(true);
    expect(spec!.thinkingLevelMap).toEqual({
      minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null,
    });
    expect(spec!.compat).toEqual({
      supportsDeveloperRole: false,
      thinkingTokenBudgetField: 'thinking_token_budget',
    });
  });

  it.each([['medium', 8192], ['high', 16384]] as const)(
    'sends a numeric thinking_token_budget under max tokens for %s', async (reasoning, expectedBudget) => {
      const [spec] = resolve([vllmConfig()]);
      const model: Model<'openai-completions'> = {
        ...spec!, name: spec!.name ?? spec!.id, api: 'openai-completions', provider: 'vllm-fixture',
        baseUrl: 'http://127.0.0.1:8000/v1', reasoning: spec!.reasoning!, input: spec!.input ?? ['text'],
        contextWindow: 128_000, maxTokens: 32_768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const requests: Array<Record<string, unknown>> = [];
      const reply = await streamChat(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
        reasoning, apiKey: 'fixture', fetch: async (input, init) => {
          requests.push(await new Request(input, init).json());
          const chunks = [{ content: 'answer' }]
            .map(delta => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n');
          return new Response(chunks.join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        },
      }).result();
      expect(reply.content).toMatchObject([{ type: 'text', text: 'answer' }]);
      expect(requests).toHaveLength(1);
      const payload = requests[0]!;
      expect(payload.thinking_token_budget).toBe(expectedBudget);
      const ceiling = Number(payload.max_tokens ?? payload.max_completion_tokens ?? model.maxTokens);
      expect(ceiling).toBe(32_768);
      expect(typeof payload.thinking_token_budget).toBe('number');
      expect(Number(payload.thinking_token_budget)).toBeLessThanOrEqual(ceiling - 1024);
      expect(payload.reasoning_effort).toBe(reasoning);
    },
  );

  it.each([
    ['no preset id', { catalogPresetId: undefined }],
    ['another preset id', { catalogPresetId: 'openai-compatible' }],
  ] as const)('leaves %s without the thinking token budget field', (_label, over) => {
    const [spec] = resolve([vllmConfig(over)]);
    expect(spec!.reasoning).toBe(true);
    expect(spec!.compat).toEqual({ supportsDeveloperRole: false });
    expect(spec!.compat).not.toHaveProperty('thinkingTokenBudgetField');
  });

  it.each(['anthropic-messages', 'openai-responses'] as const)(
    'leaves %s routes on the vLLM preset without the thinking token budget field', (wireProtocol) => {
      const [spec] = resolve([vllmConfig({ wireProtocol })]);
      expect(spec!.compat ?? {}).not.toHaveProperty('thinkingTokenBudgetField');
    },
  );

  it('leaves vLLM chat models with reasoning disabled free of the budget field', () => {
    const [spec] = resolve([vllmConfig({}, { reasoning: false, reasoningEfforts: undefined })]);
    expect(spec!.reasoning).toBe(false);
    expect(spec!.compat).toEqual({ supportsDeveloperRole: false });
    expect(spec!.compat).not.toHaveProperty('thinkingTokenBudgetField');
  });

  it('keeps a bundled model compat budget field instead of overwriting it', () => {
    const bundled = new Map([['vllm', new Map([
      ['bundled-vllm-reasoner', piBundledModel('bundled-vllm-reasoner', 'openai-completions', {
        baseUrl: 'http://127.0.0.1:8000/v1',
        compat: { supportsDeveloperRole: false, thinkingFormat: 'qwen', thinkingTokenBudgetField: 'thinking_budget' },
      })],
    ])]]);
    const [spec] = resolve([vllmConfig({}, { id: 'bundled-vllm-reasoner' })], bundled);
    expect(spec!.compat).toEqual({
      supportsDeveloperRole: false, thinkingFormat: 'qwen', thinkingTokenBudgetField: 'thinking_budget',
    });
  });
});

it('skips custom providers whose pi runtime has headersState unknown even when an API key is readable while keeping healthy providers', () => {
  const skipped: Array<{ id: string; reason: string }> = [];
  const result = buildPiNativeProvidersFromConfigs(
    [
      {
        id: 'broken-headers',
        name: 'Broken Headers',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://broken.example.invalid/v1',
            wireProtocol: 'openai-chat',
            headersState: 'unknown',
            models: [{ id: 'gpt-broken', name: 'GPT Broken' }],
          },
        },
      },
      {
        id: 'healthy-provider',
        name: 'Healthy Provider',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://healthy.example.invalid/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-healthy', name: 'GPT Healthy' }],
          },
        },
      },
    ],
    (id) => (id === 'broken-headers' ? 'invalid-broken-key' : 'invalid-healthy-key'),
    (id, reason) => skipped.push({ id, reason }),
  );

  expect(result.providers.map((provider) => provider.id)).toEqual(['healthy-provider']);
  expect(Object.values(result.env)).toEqual(['invalid-healthy-key']);
  expect(skipped).toEqual([{ id: 'broken-headers', reason: 'custom headers are unreadable' }]);
});
