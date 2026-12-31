import { describe, expect, it } from 'vitest';
import { previousModelGenerations } from '../modelGeneration.js';
import { buildUserProvider, DEFAULT_CUSTOM_CONTEXT_WINDOW } from '../user-provider.js';
import { isChatEligible } from '../classification.js';
import { BUNDLED_CATALOG } from '../builtin.js';
import { providerModelGenerationRecord, providerModelMetadata, providerModelRecord, providerPresetModelRecord, providerModelAdapterId } from '../providerModelCatalog.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { mergeDiscoveredRuntimeModels, resolveModelMetadata } from '../modelMetadataLayers.js';
import { registryModelIdentity } from '../registryModelIdentity.js';
import type { ModelRegistry } from '../modelAccessBean.js';
import type { ProviderRuntimeModelConfig, ProviderWireProtocol } from '../types.js';

const build = (models: ProviderRuntimeModelConfig[], wireProtocol: ProviderWireProtocol = 'openai-responses') => {
  const runtime = { baseUrl: 'https://relay.example/v1', wireProtocol, models };
  return buildUserProvider({ id: 'my-sub2api', name: 'Relay', runtimes: {
    codex: runtime, pi: runtime, 'claude-code': runtime,
  } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
};
const discovered = (id: string, metadata = {}) => mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [{ id, ...metadata }] })!);

describe('bare model IDs on a custom connection', () => {
  it.each(['anthropic-messages', 'openai-responses', 'openai-chat'] as const)(
    'uses public limits from a matching registry reference on %s without rewriting the route', wire => {
      const expected = [
        { id: 'glm-5.1', contextWindow: 200000, efforts: [] },
        { id: 'glm-5.2', contextWindow: 1000000, maxOutput: 131072, efforts: ['minimal', 'high', 'max'], defaultEffort: 'high' },
        { id: 'kimi-k2.6', contextWindow: 262144, efforts: [] },
        { id: 'qwen3.7-max', contextWindow: 992000, efforts: [] },
        { id: 'qwen3.8-max', contextWindow: 983616, efforts: ['low', 'medium', 'high', 'xhigh'] },
      ];
      const saved = expected.flatMap(({ id }) => discovered(id));
      const provider = build(saved, wire);
      for (const agent of ['codex', 'pi', 'claude-code'] as const) {
        expect(provider.models[agent]).toMatchObject(expected.map((model, i) => ({
          ...model, name: model.id, contextWindowVerified: false, userModelConfig: saved[i],
        })));
        expect(provider.routing[agent]?.upstream).toBe('https://relay.example/v1');
      }
    },
  );

  it('keeps gateway declarations and saved settings ahead of public limits after reopening', () => {
    const models = [
      ...discovered('glm-5.2', { context_window: 64000, reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } }),
      { ...discovered('qwen3.8-max')[0]!, contextWindow: 72000, reasoning: false },
    ];
    const reopened = build(JSON.parse(JSON.stringify(models)));
    expect(reopened.models.codex).toMatchObject([
      { id: 'glm-5.2', contextWindow: 64000, contextWindowVerified: true, efforts: ['high'] },
      { id: 'qwen3.8-max', contextWindow: 72000, contextWindowExplicit: true, efforts: [], defaultEffort: null },
    ]);
  });

  it('requires an unambiguous active reference and never imports supplier overrides', () => {
    const id = 'fixture-bare';
    const base = { id: 'vendor/' + id, aliases: [], defaults: { contextWindow: 96000, supportsFastMode: true } };
    const entry = { id: 'supplier/' + id, name: 'Supplier', modelRef: base.id,
      routes: [{ providerId: 'supplier', modelId: id, agents: ['codex' as const], defaults: { contextWindow: 12345 } }] };
    const registry: ModelRegistry = { schemaVersion: 4, updatedAt: '2026-12-01T00:00:00Z', baseModels: [base], models: [entry] };
    const project = (modelRegistry: ModelRegistry, model: ProviderRuntimeModelConfig = { id, name: id }) =>
      buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        codex: { baseUrl: 'https://relay.example/v1', models: [model] },
      } }, { modelRegistry }).models.codex![0]!;
    expect(project(registry)).toMatchObject({ contextWindow: 96000, contextWindowVerified: false });
    expect(project(registry).supportsFastMode).toBeUndefined();
    expect(project(registry, { id, name: id, opaqueModelId: true }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(project({ ...registry, models: [] }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(project({ ...registry, models: [{ ...entry, status: 'retired' }] }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    const other = { ...base, id: 'other/' + id };
    expect(project({ ...registry, baseModels: [base, other] }).contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    const conflict = { ...entry, id: 'second/model', modelRef: 'other/model',
      routes: [{ ...entry.routes[0], providerId: 'second' }] };
    expect(project({ ...registry, models: [entry, conflict], baseModels: [base, { ...other, id: conflict.modelRef }] })
      .contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(project({ ...registry, baseModels: [base, { ...base, id: 'private/model', aliases: [id],
      defaults: { contextWindow: 82000, supportsFastMode: false } }] }).contextWindow).toBe(82000);
  });
});

describe('new model generation defaults', () => {
  it('imports future GPT generations across all engines without requiring the old model in the account', () => {
    for (const id of ['gpt-7-sol', 'gpt-8-sol', 'openai/gpt-9-luna']) {
      const oldId = id.includes('luna') ? 'gpt-6-luna' : 'gpt-6.1-sol';
      const previous = build(discovered(oldId)).models.codex![0]!;
      const saved = discovered(id);
      const provider = build(saved);
      for (const agent of ['codex', 'pi', 'claude-code'] as const) {
        const model = provider.models[agent]![0]!;
        expect(model).toMatchObject({ id, name: id, efforts: previous.efforts,
          defaultEffort: previous.defaultEffort, contextWindow: 272000,
          maxOutput: previous.maxOutput, supportsImageInput: true, contextWindowVerified: false });
        expect(model.cost).toBeUndefined();
        expect(model.userModelConfig).toEqual(saved[0]);
      }
    }
  });

  it.each(['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna'])(
    'keeps the public capacity beside the 272K working default for %s on the official API', id => {
      const runtime = { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses' as const, models: discovered(id) };
      const provider = buildUserProvider({ id: 'openai-api', name: 'OpenAI API', runtimes: { codex: runtime, pi: runtime } },
        { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      for (const agent of ['codex', 'pi'] as const) {
        expect(provider.models[agent]![0]).toMatchObject({ id, contextWindow: 272000,
          contextWindowMax: 1050000, contextWindowVerified: true });
      }
    });

  it('uses a target maximum-only report before inherited working windows without verifying it', () => {
    const provider = build([
      { id: 'private-6-sol', name: 'Old', discoveredMetadata: { contextWindow: 272000 } },
      ...discovered('private-7-sol', { max_context_window: 64000 }),
      ...discovered('gpt-9-sol', { max_context_window: 32000 }),
    ]);
    for (const agent of ['codex', 'pi', 'claude-code'] as const) {
      expect(provider.models[agent]![1]).toMatchObject({ contextWindow: 64000,
        contextWindowMax: 64000, contextWindowVerified: false });
      expect(provider.models[agent]![2]).toMatchObject({ contextWindow: 32000,
        contextWindowMax: 32000, contextWindowVerified: false });
    }
  });

  it('takes the closest same-connection generation, preserves explicit disables, and never changes routing', () => {
    const provider = build([
      { id: 'private-6-sol', name: 'Six', discoveredMetadata: { efforts: ['low', 'high'], defaultEffort: 'high', contextWindow: 64000, supportsFastMode: true } },
      { id: 'private-7-sol', name: 'Seven', discoveredMetadata: { efforts: [], supportsFastMode: false } },
      { id: 'private-8-sol', name: 'Eight' },
    ]);
    expect(provider.models.codex![2]).toMatchObject({ id: 'private-8-sol', name: 'Eight',
      efforts: [], defaultEffort: null, contextWindow: 64000, supportsFastMode: false });
    expect(provider.routing.codex?.upstream).toBe('https://relay.example/v1');
  });

  it('prefers a newer account declaration over the older public catalog', () => {
    const models = build([
      { id: 'gpt-8-sol', name: 'Eight', discoveredMetadata: { efforts: ['high'], defaultEffort: null,
        contextWindow: 48000, maxOutputTokens: 4000, supportsFastMode: true } },
      ...discovered('gpt-9-sol'),
    ]).models.codex!;
    expect(models[1]).toMatchObject({ efforts: ['high'], defaultEffort: null,
      contextWindow: 48000, maxOutput: 4000, supportsFastMode: true });
  });

  it('refresh replaces inherited values, while target user settings survive', () => {
    const initial = discovered('gpt-9-sol');
    expect(build(initial).models.pi![0]!.efforts.length).toBeGreaterThan(0);
    const refreshed = mergeDiscoveredRuntimeModels(initial, parseModelsListResponse({ data: [{ id: 'gpt-9-sol',
      supported_reasoning_levels: ['low', 'high'], default_reasoning_level: 'high',
      context_window: 32000, input_modalities: ['text'], service_tiers: [],
    }] })!);
    expect(build(refreshed).models.pi![0]).toMatchObject({ efforts: ['low', 'high'], defaultEffort: 'high',
      contextWindow: 32000, supportsImageInput: false, supportsFastMode: false });
    refreshed[0]!.contextWindow = 16000;
    refreshed[0]!.reasoning = false;
    expect(build(refreshed).models.pi![0]).toMatchObject({ efforts: [], defaultEffort: null, contextWindow: 16000 });
  });

  it('verifies only the target window across engines, including declarations equal to inherited defaults', () => {
    const initial: [ProviderRuntimeModelConfig, ProviderRuntimeModelConfig] = [
      { id: 'private-6-sol', name: 'Old', discoveredMetadata: { contextWindow: 64000 } },
      { id: 'private-7-sol', name: 'New' },
    ];
    for (const target of [
      initial[1],
      { ...initial[1], discoveredMetadata: { contextWindow: 64000 } },
      { ...initial[1], contextWindow: 32000 },
    ]) {
      const provider = build([initial[0], target]);
      for (const agent of ['codex', 'pi', 'claude-code'] as const) {
        expect(provider.models[agent]![0]).toMatchObject({ contextWindowVerified: true });
        expect(provider.models[agent]![1]).toMatchObject({
          contextWindow: target.contextWindow ?? 64000,
          contextWindowVerified: target !== initial[1],
        });
      }
    }
  });

  it.each([
    ['image_generation', 'imageModels'],
    ['video_generation', 'videoModels'],
    ['embedding', 'embeddingModels'],
  ] as const)('does not inherit %s membership, but preserves the target declaration', (mode, field) => {
    for (const declared of [false, true]) {
      const provider = build([
        { id: 'private-6-sol', name: 'Old', discoveredMetadata: { mode, contextWindow: 64000 } },
        { id: 'private-7-sol', name: 'New', discoveredMetadata: declared ? { mode } : {} },
      ]);
      for (const agent of ['codex', 'pi', 'claude-code'] as const) {
        const target = provider.models[agent]![1]!;
        expect(target.contextWindow).toBe(64000);
        expect(target.mode).toBe(declared ? mode : undefined);
        expect(isChatEligible(target)).toBe(!declared);
      }
      expect(provider[field]?.map(model => model.id)).toEqual(
        declared ? ['private-6-sol', 'private-7-sol'] : ['private-6-sol'],
      );
    }
  });

  it('does not inherit from another variant, protocol, private namespace or endpoint', () => {
    const target = { id: 'private-9-sol', name: 'New' };
    for (const source of [
      { id: 'private-8-luna', name: 'Different variant' },
      { id: 'team/private-8-sol', name: 'Private namespace' },
      { id: 'private-8-sol', name: 'Other API', api: 'anthropic-messages' as const },
      { id: 'private-8-sol', name: 'Other endpoint', route: { baseUrl: 'https://other.example/v1', wireProtocol: 'openai-responses' as const } },
    ]) {
      expect(build([{ ...source, reasoning: true, reasoningEfforts: ['high'] }, target]).models.pi![1]!.efforts).toEqual([]);
    }
  });

  it('does not switch the adapter of an already known model while filling defaults', () => {
    const model = build(discovered('claude-sonnet-4-6'), 'anthropic-messages').models.codex![0]!;
    expect(model.api).toBeUndefined();
    expect(model.route).toBeUndefined();
  });

  it('compares numeric generations and keeps model sizes and variants separate', () => {
    const ids = ['gpt-9-sol', 'gpt-6-sol', 'gpt-10-sol', 'gpt-7-luna'];
    expect(previousModelGenerations('gpt-11-sol', ids, id => id)).toEqual(['gpt-6-sol', 'gpt-9-sol', 'gpt-10-sol']);
    expect(previousModelGenerations('grok-4.10', ['grok-4.9', 'grok-4.11'], id => id)).toEqual(['grok-4.9']);
    expect(previousModelGenerations('claude-sonnet-6', ['claude-sonnet-4-6', 'claude-sonnet-5', 'claude-opus-5'], id => id)).toEqual(['claude-sonnet-4-6', 'claude-sonnet-5']);
    expect(previousModelGenerations('qwen4-30b', ['qwen3-235b', 'qwen3-30b'], id => id)).toEqual(['qwen3-30b']);
  });

  it.each([
    ['private-7b', 'private-70b'],
    ['gpt-oss-20b', 'gpt-oss-120b'],
    ['private-0.5b', 'private-1.5b'],
    ['private-350m', 'private-700m'],
    ['mixtral-8x7b', 'mixtral-8x22b'],
  ])('does not treat parameter sizes %s and %s as generations', (small, large) => {
    expect(previousModelGenerations(large, [small], id => id)).toEqual([]);
    const target = build([
      { id: small, name: small, discoveredMetadata: { contextWindow: 64000,
        efforts: ['high'], supportsImageInput: true, supportsFastMode: true } },
      { id: large, name: large },
    ]).models.pi![1]!;
    expect(target.efforts).toEqual([]);
    expect(target.supportsFastMode).not.toBe(true);
    expect(target.supportsImageInput).not.toBe(true);
  });

  it('normalizes long trailing slashes without treating internal slashes as the same endpoint', () => {
    const endpoint = 'https://api.openai.com/v1';
    const slashes = '/'.repeat(100_000);
    const source = providerModelRecord('gpt-5.6-sol', endpoint, 'openai-responses');
    expect(source).toBeDefined();
    expect(providerModelRecord('gpt-5.6-sol', ` ${endpoint}${slashes} `, 'openai-responses')).toBe(source);
    expect(providerModelRecord('gpt-5.6-sol', `${endpoint}${slashes}other`, 'openai-responses')).toBeUndefined();
  });

  it('uses the exact manufacturer adapter before a predecessor on compatible relays', () => {
    const exact = providerModelRecord('gpt-5.4', 'https://api.openai.com/v1', 'openai-responses')!;
    expect(exact).toBeDefined();
    const relay = providerModelGenerationRecord('gpt-5.4', 'https://relay.example/v1', 'openai-responses')!;
    const { headers: _headers, ...parameters } = exact.execution.pi;
    expect(relay.inheritedFrom).toBe('gpt-5.4');
    expect(relay.execution.pi).toEqual(parameters);
    expect(relay.upstream).toBe('https://relay.example/v1');
    expect(relay.cost).toBeUndefined();
    expect(relay.execution.pi.headers).toBeUndefined();
    expect(providerModelGenerationRecord('gpt-5.4', 'https://relay.example/v1', 'anthropic-messages')).toBeUndefined();
  });

  it.each([
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-fable-5-1',
    'claude-fable-5-2',
  ])(
    'keeps message-scoped effort local to the declared endpoint for %s', (id) => {
      const official = providerModelGenerationRecord(id, 'https://api.anthropic.com/', 'anthropic-messages')!;
      const original = structuredClone(official);
      const relay = providerModelGenerationRecord(id, 'https://relay.example/v1', 'anthropic-messages')!;
      expect(relay.execution.pi.compat).not.toHaveProperty('supportsMidConvoEffort');
      expect(relay.execution.pi.compat).toMatchObject({ forceAdaptiveThinking: true });
      expect(relay.execution.pi.thinkingLevelMap).toEqual(official.execution.pi.thinkingLevelMap);
      if (id.endsWith('-5-6')) {
        expect(official.execution.pi.thinkingLevelMap).toMatchObject({ off: null, xhigh: 'xhigh', max: 'max' });
        expect(official.execution.pi.compat).toMatchObject({ supportsTemperature: false });
      }
      expect(official.execution.pi.compat).toMatchObject({ supportsMidConvoEffort: true });
      expect(providerModelGenerationRecord(id, 'https://api.anthropic.com/', 'anthropic-messages')).toEqual(original);
      const preset = providerModelGenerationRecord(id, 'https://account.example', 'anthropic-messages', 'anthropic-api')!;
      expect(preset.execution.pi.compat).not.toHaveProperty('supportsMidConvoEffort');
    },
  );

  it('does not treat a saved Anthropic preset ID as a message-scoped effort declaration', () => {
    const official = providerPresetModelRecord('anthropic-api', 'claude-opus-5', 'anthropic-messages')!;
    const original = structuredClone(official);
    for (const endpoint of ['https://relay.example', 'https://api.anthropic.com/proxy']) {
      const relay = providerPresetModelRecord('anthropic-api', 'claude-opus-5', 'anthropic-messages', endpoint)!;
      expect(relay.execution.pi.compat).not.toHaveProperty('supportsMidConvoEffort');
      expect(relay.execution.pi.compat).toMatchObject({ forceAdaptiveThinking: true });
    }
    expect(providerPresetModelRecord('anthropic-api', 'claude-opus-5', 'anthropic-messages', 'https://api.anthropic.com/')!
      .execution.pi.compat).toMatchObject({ supportsMidConvoEffort: true });
    expect(official).toEqual(original);
  });

  it('retains exact adapter metadata across engines even without Registry entries', () => {
    const exact = providerModelRecord('grok-4.7', 'https://api.x.ai/v1', 'openai-responses')!;
    expect(exact).toBeDefined();
    const runtime = { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses' as const,
      models: discovered('grok-4.7') };
    const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
      codex: runtime, pi: runtime, 'claude-code': runtime,
    } }, { modelRegistry: { schemaVersion: 4, updatedAt: '2026-09-24T00:00:00Z', models: [] } });
    for (const agent of ['codex', 'pi', 'claude-code'] as const) {
      expect(provider.models[agent]![0]).toMatchObject({
        contextWindow: exact.contextWindow, efforts: exact.efforts,
        supportsImageInput: exact.supportsImageInput, contextWindowVerified: true,
      });
    }
  });

  it('clears inherited image input after text-only discovery without changing predecessor or output modalities', () => {
    const source: ProviderRuntimeModelConfig = { id: 'private-6-sol', name: 'Old', discoveredMetadata: {
      modalities: { input: ['text', 'image'], output: ['text', 'image'] }, supportsImageInput: true,
    } };
    const provider = build([source, ...discovered('private-7-sol', { input_modalities: ['text'] })]);
    for (const agent of ['codex', 'pi', 'claude-code'] as const) {
      expect(provider.models[agent]![1]).toMatchObject({ supportsImageInput: false,
        modalities: { input: ['text'], output: ['text', 'image'] } });
      expect(provider.models[agent]![0]).toMatchObject({ supportsImageInput: true,
        modalities: { input: ['text', 'image'], output: ['text', 'image'] } });
    }
    expect(source.discoveredMetadata?.modalities?.input).toEqual(['text', 'image']);
  });

  it('drops only inherited capacity when the target declares a larger working window', () => {
    for (const ownMax of [undefined, 256000]) {
      const provider = build([
        { id: 'private-6-sol', name: 'Old', discoveredMetadata: { contextWindow: 64000, contextWindowMax: 64000 } },
        { id: 'private-7-sol', name: 'New', discoveredMetadata: { contextWindow: 128000,
          ...(ownMax !== undefined ? { contextWindowMax: ownMax } : {}) } },
      ]);
      for (const agent of ['codex', 'pi', 'claude-code'] as const) {
        const model = provider.models[agent]![1]!;
        expect(model.contextWindow).toBe(128000);
        expect(model.contextWindowMax).toBe(ownMax);
      }
    }
  });

  it('reuses serializer mappings without copying the predecessor identity, prices, endpoint or headers', () => {
    const source = providerModelRecord('gpt-6.2-sol', 'https://api.openai.com/v1', 'openai-responses')!;
    const inherited = providerModelGenerationRecord('gpt-9-sol', 'https://relay.example/v1', 'openai-responses')!;
    expect(inherited).toMatchObject({ id: 'gpt-9-sol', name: 'gpt-9-sol', upstream: 'https://relay.example/v1', inheritedFrom: 'gpt-6.2-sol' });
    expect(inherited.execution.pi.thinkingLevelMap).toEqual(source.execution.pi.thinkingLevelMap);
    expect(inherited.execution.pi.compat).toEqual(source.execution.pi.compat);
    expect(inherited.cost).toBeUndefined();
    expect(inherited.execution.pi.headers).toBeUndefined();
    expect(providerModelGenerationRecord('gpt-9-sol', 'https://relay.example/v1', 'anthropic-messages')).toBeUndefined();
  });

  it('does not lend a vendor thinking dialect to an unmatched custom chat endpoint (#9808)', () => {
    const upstream = 'https://developer.amd.example/v1';
    for (const id of ['DeepSeek-V4.1-Flash', 'deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash']) {
      const inherited = providerModelGenerationRecord(id, upstream, 'openai-completions');
      expect(inherited, id).toBeDefined();
      expect(inherited!.execution.pi.compat?.thinkingFormat, id).toBeUndefined();
      expect(inherited!.execution.pi.thinkingLevelMap, id).toBeDefined();
    }
    const official = providerModelRecord('deepseek-v4-flash', 'https://api.deepseek.com', 'openai-completions')!;
    expect(official.execution.pi.compat?.thinkingFormat).toBe('deepseek');
    const sameHost = providerModelGenerationRecord('DeepSeek-V4.1-Flash', 'https://api.deepseek.com/v1', 'openai-completions')!;
    expect(sameHost.execution.pi.compat?.thinkingFormat).toBe('deepseek');
  });

  it('keeps the dialect for an account-pinned template but not for a self-hosted one (#9808)', () => {
    const cloudflare = providerModelGenerationRecord(
      'workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017',
      'https://gateway.ai.cloudflare.com/v1/account-id/gateway-id/compat',
      'openai-completions',
      'cloudflare-ai-gateway',
    )!;
    expect(cloudflare.execution.pi.compat?.thinkingFormat).toBe('deepseek');
    expect(cloudflare.execution.pi.compat?.supportsReasoningEffort).toBe(false);

    const selfHosted = providerModelGenerationRecord(
      'deepseek-v4.1-flash',
      'https://developer.amd.example/v1',
      'openai-completions',
    )!;
    expect(selfHosted.execution.pi.compat?.thinkingFormat).toBeUndefined();
  });
});


it('preserves canonical API metadata, including explicit negative capabilities', () => {
  const metadata = { nativeApi: 'openai-responses', contextWindow: 1000000, maxOutputTokens: 32000,
    supportsFastMode: false, supportsToolCalls: false, supportsImageInput: false,
    efforts: ['low', 'high'], defaultEffort: 'low', reasoningRequired: true };
  const result = parseModelsListResponse({ data: [{ id: 'gpt-7-sol', ...metadata }] });
  expect(result?.[0]?.discoveredMetadata).toMatchObject(metadata);
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const provider = build(mergeDiscoveredRuntimeModels([], result!));
    expect(provider.models[agent]?.[0]).toMatchObject({ maxOutput: 32000,
      supportsFastMode: false, supportsToolCalls: false, supportsImageInput: false,
      efforts: ['low', 'high'] });
  }
});


it('resolves inherited adapters only within a matching connection or explicit preset', () => {
  const inherited = providerModelGenerationRecord('claude-opus-9', 'https://account.example/v1', 'anthropic-messages', 'cloudflare-ai-gateway')!;
  expect(inherited).toBeDefined();
  expect(providerModelAdapterId(inherited, 'cloudflare-ai-gateway')).toBe('cloudflare-ai-gateway');
  expect(providerModelAdapterId(inherited)).toBeUndefined();
  expect(providerModelAdapterId({ ...inherited, execution: { pi: { api: 'google-generative-ai' } } }, 'cloudflare-ai-gateway')).toBeUndefined();
  expect(inherited.execution.pi.headers).toBeUndefined();
  expect(inherited.cost).toBeUndefined();
});

it('compares normalized families while preserving stable version ties and suffixes', () => {
  const ids = ['X-AI/GPT-02.01-sol', 'gpt-2-1-sol', 'Google/Gpt-1-sol', 'gpt-2-sol-extra', 'gpt-3-sol'];
  expect(previousModelGenerations('OPENAI/GPT-3-sol', ids, id => id)).toEqual([
    'Google/Gpt-1-sol', 'X-AI/GPT-02.01-sol', 'gpt-2-1-sol',
  ]);
  expect(previousModelGenerations('qwen/model-8b', ['model-7b', 'model-1.5x2b'], id => id)).toEqual([]);
});

describe('dated model snapshot inheritance', () => {
  it('orders undated base and earlier dated snapshots ahead of newer snapshots without reversing undated models', () => {
    const candidates = [
      'deepseek-v4-flash',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1017',
      'deepseek-v4.1-flash-1214',
      'deepseek-v4.1-flash-1214-fast',
    ];
    expect(previousModelGenerations('deepseek-v4.1-flash-1214', candidates, id => id)).toEqual([
      'deepseek-v4-flash',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1017',
    ]);
    expect(previousModelGenerations('deepseek-v4.1-flash-0115', candidates, id => id)).toEqual([
      'deepseek-v4-flash',
      'deepseek-v4.1-flash',
    ]);
    expect(previousModelGenerations('deepseek-v4.1-flash', candidates, id => id)).toEqual([
      'deepseek-v4-flash',
    ]);
    expect(previousModelGenerations('deepseek-v4-1-flash-261214', candidates, id => id)).toEqual([
      'deepseek-v4-flash',
      'deepseek-v4.1-flash',
    ]);
    expect(previousModelGenerations('private-1214', ['private-1017'], id => id)).toEqual([]);
  });

  it.each(['aliyun-bailian-token-plan-cn', 'aliyun-bailian-token-plan-team-cn'])(
    'resolves %s DeepSeek V4.1 Flash 1201 efforts, Claude Chat interface, and Pi thinking compat across all harnesses',
    presetId => {
      const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === presetId)!;
      const modelId = 'deepseek-v4.1-flash-1201';
      const provider = buildUserProvider({
        id: `fixture-${presetId}`,
        name: 'Bailian Token Plan',
        runtimes: Object.fromEntries(
          (['claude-code', 'codex', 'pi'] as const).map(agent => [agent, {
            ...preset.runtimes[agent]!,
            catalogPresetId: presetId,
            models: [{ id: modelId, name: modelId }],
          }]),
        ),
      }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });

      const base = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
      expect(provider.models['claude-code']![0]).toMatchObject({
        id: modelId,
        api: 'openai-completions',
        route: { baseUrl: base, wireProtocol: 'openai-chat' },
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        selectedInterface: { profileId: `${presetId}-openai-completions`, wireModelId: modelId },
      });
      expect(provider.models['claude-code']![0]!.effortsUnknown).toBeUndefined();

      expect(provider.models.codex![0]).toMatchObject({
        id: modelId,
        api: 'openai-responses',
        route: { baseUrl: base, wireProtocol: 'openai-responses' },
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        selectedInterface: { profileId: `${presetId}-openai-responses`, wireModelId: modelId },
      });
      expect(provider.models.codex![0]!.effortsUnknown).toBeUndefined();

      expect(provider.models.pi![0]).toMatchObject({
        id: modelId,
        api: 'openai-completions',
        piApi: 'openai-completions',
        route: { baseUrl: base, wireProtocol: 'openai-chat' },
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        reasoningRequired: true,
        selectedInterface: { profileId: `${presetId}-openai-completions`, wireModelId: modelId },
      });
      expect(provider.models.pi![0]!.effortsUnknown).toBeUndefined();

      const piRecord = providerModelGenerationRecord(modelId, base, 'openai-completions', presetId)!;
      expect(piRecord).toBeDefined();
      expect(piRecord.efforts).toEqual(['low', 'high', 'max']);
      expect(piRecord.defaultEffort).toBe('high');
      expect(piRecord.execution.pi.thinkingLevelMap).toMatchObject({
        off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
      });
      expect(piRecord.execution.pi.compat).toMatchObject({
        thinkingFormat: 'qwen', supportsReasoningEffort: true, supportsDeveloperRole: false, supportsStore: false,
      });
    },
  );

  it('does not inherit capabilities across incomparable YYYY-MM-DD and MMDD snapshots on any runtime', () => {
    const isolated = build([
      {
        id: 'private-1-flash-2026-12-14',
        name: 'YMD Snapshot',
        discoveredMetadata: { contextWindow: 128000, efforts: ['low', 'high'], supportsImageInput: true },
      },
      { id: 'private-1-flash-1017', name: 'MMDD Snapshot' },
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const mmdd = isolated.models[agent]![1]!;
      expect(mmdd.contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
      expect(mmdd.efforts).toEqual([]);
      expect(mmdd.supportsImageInput).not.toBe(true);
    }

    const withUndatedAndEarlier = build([
      { id: 'private-1-flash', name: 'Base', discoveredMetadata: { contextWindow: 64000, efforts: ['low'] } },
      {
        id: 'private-1-flash-2026-12-14',
        name: 'YMD Snapshot',
        discoveredMetadata: { contextWindow: 256000, efforts: ['low', 'high', 'max'], supportsImageInput: true },
      },
      { id: 'private-1-flash-0801', name: 'Earlier MMDD', discoveredMetadata: { maxOutputTokens: 16000 } },
      { id: 'private-1-flash-1017', name: 'Later MMDD' },
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const ymd = withUndatedAndEarlier.models[agent]![1]!;
      const mmdd = withUndatedAndEarlier.models[agent]![3]!;
      expect(ymd).toMatchObject({ contextWindow: 256000, efforts: ['low', 'high', 'max'], supportsImageInput: true });
      expect(ymd.maxOutput).not.toBe(16000);
      expect(mmdd).toMatchObject({ contextWindow: 64000, maxOutput: 16000, efforts: ['low'] });
      expect(mmdd.supportsImageInput).not.toBe(true);
    }

    const withImportPath = build([
      {
        id: 'deepseek-v4.1-flash-2026-12-14',
        name: 'YMD Snapshot',
        discoveredMetadata: { contextWindow: 512000, supportsImageInput: true },
      },
      { id: 'deepseek-v4.1-flash-1017', name: 'MMDD Snapshot' },
    ], 'openai-chat');
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const mmdd = withImportPath.models[agent]![1]!;
      expect(mmdd.contextWindow).not.toBe(512000);
      expect(mmdd.supportsImageInput).not.toBe(true);
    }
  });

  it('preserves exact reasoning-off support on Hugging Face DeepSeek-V4.1-Flash over earlier mandatory-reasoning snapshots', () => {
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'huggingface')!;
    const base = 'https://router.huggingface.co/v1';
    const predecessor = providerModelRecord('deepseek-ai/DeepSeek-V4-Flash-0731', base, 'openai-completions')!;
    const target = providerModelRecord('deepseek-ai/DeepSeek-V4.1-Flash', base, 'openai-completions')!;
    expect(providerModelMetadata(predecessor).reasoningRequired).toBe(true);
    expect(providerModelMetadata(target).reasoningRequired).toBe(false);

    const buildHuggingFace = (modelId: string) => buildUserProvider({
      id: 'fixture-huggingface',
      name: 'Hugging Face',
      runtimes: Object.fromEntries(
        (['claude-code', 'codex', 'pi'] as const).map(agent => [agent, {
          ...preset.runtimes[agent]!,
          catalogPresetId: 'huggingface',
          models: [{ id: modelId, name: modelId }],
        }]),
      ),
    }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });

    const exact = buildHuggingFace('deepseek-ai/DeepSeek-V4.1-Flash');
    const ymdSnapshot = buildHuggingFace('deepseek-ai/DeepSeek-V4.1-Flash-2026-12-14');
    const laterMmddSnapshot = buildHuggingFace('deepseek-ai/DeepSeek-V4.1-Flash-1214');
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(exact.models[agent]![0]!.reasoningRequired, `exact/${agent}`).toBe(false);
    }
    for (const agent of ['claude-code', 'pi'] as const) {
      expect(ymdSnapshot.models[agent]![0]!.reasoningRequired, `ymd/${agent}`).toBe(false);
      expect(laterMmddSnapshot.models[agent]![0]!.reasoningRequired, `mmdd/${agent}`).toBe(true);
    }
  });

  it.each([
    { presetId: 'mistral', modelId: 'deepseek-v4-1-flash-1214', expectedApi: 'mistral-conversations' },
    { presetId: 'mistral', modelId: 'deepseek-v4-1-flash-0901', expectedApi: 'mistral-conversations' },
    { presetId: 'google-vertex', modelId: 'gemini-2.5-pro-1214', expectedApi: 'google-vertex' },
    { presetId: 'azure-openai-responses', modelId: 'gpt-5.4-1214', expectedApi: 'azure-openai-responses' },
  ])('preserves preset-native API $expectedApi for unlisted dated snapshot $modelId on $presetId', ({ presetId, modelId, expectedApi }) => {
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === presetId)!;
    const provider = buildUserProvider({
      id: `fixture-${presetId}`,
      name: preset.name,
      runtimes: Object.fromEntries(
        (['claude-code', 'codex', 'pi'] as const).map(agent => [agent, {
          ...preset.runtimes[agent]!,
          catalogPresetId: presetId,
          models: [{ id: modelId, name: modelId }],
        }]),
      ),
    }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });

    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const model = provider.models[agent]![0]!;
      expect(model.api, `${presetId}/${agent}`).toBe(expectedApi);
      if (agent === 'pi') expect(model.piApi, `${presetId}/pi`).toBe(expectedApi);
    }
  });

  it('checks dated Anthropic IDs before inheriting base model capabilities or route defaults', () => {
    const id = 'claude-opus-5-20261117';
    const registry: ModelRegistry = {
      schemaVersion: 6,
      updatedAt: '2026-12-30T00:00:00Z',
      baseModels: [{
        id: 'claude-opus-4-6-20260205',
        aliases: [],
        defaults: { efforts: ['low', 'high', 'max'], supportsImageInput: true },
      }],
      models: [{
        id: 'claude-opus-5',
        name: 'Opus 5',
        routes: [{ providerId: 'anthropic', modelId: 'claude-opus-5', agents: ['claude-code'], defaults: { maxOutputTokens: 8192 } }],
      }],
    };
    expect(resolveModelMetadata(registry, 'anthropic', id)).toMatchObject({
      efforts: ['low', 'high', 'max'], supportsImageInput: true, maxOutputTokens: 8192,
    });
    const isolated = resolveModelMetadata({
      ...registry,
      modelIdentity: { families: [{ id: 'distinct', label: 'Distinct', ids: [id] }] },
    }, 'anthropic', id);
    expect(isolated.efforts).toBeUndefined();
    expect(isolated.supportsImageInput).toBeUndefined();
    expect(isolated.maxOutputTokens).toBeUndefined();
  });

  it('validates original chatgpt/ IDs before stripping prefix or inheriting OpenAI generations', () => {
    const id = 'chatgpt/gpt-6.2-1214';
    const registry: ModelRegistry = {
      schemaVersion: 6,
      updatedAt: '2026-12-30T00:00:00Z',
      baseModels: [{
        id: 'gpt-6.1',
        aliases: [],
        defaults: { contextWindow: 2_048_000, efforts: ['high', 'max'], supportsImageInput: true },
      }],
      models: [{
        id: 'gpt-6.2-1214',
        name: 'GPT 6.2 1214',
        routes: [{ providerId: 'openai', modelId: 'gpt-6.2-1214', agents: ['codex'], defaults: { maxOutputTokens: 16_384 } }],
      }],
    };
    expect(resolveModelMetadata(registry, 'openai', id)).toMatchObject({
      contextWindow: 2_048_000, efforts: ['high', 'max'], supportsImageInput: true, maxOutputTokens: 16_384,
    });
    const isolatedRegistry: ModelRegistry = {
      ...registry,
      modelIdentity: { families: [{ id: 'distinct-chatgpt', label: 'Distinct ChatGPT', ids: [id] }] },
    };
    for (const candidate of [id, `${id}[1m]`]) {
      const isolated = resolveModelMetadata(isolatedRegistry, 'openai', candidate);
      expect(isolated.contextWindow, candidate).toBeUndefined();
      expect(isolated.efforts, candidate).toBeUndefined();
      expect(isolated.supportsImageInput, candidate).toBeUndefined();
      expect(isolated.maxOutputTokens, candidate).toBeUndefined();
    }
  });

  it('respects published modelIdentity exact IDs during capability inheritance across public, local, and metadata paths', () => {
    const baseRegistry: ModelRegistry = {
      schemaVersion: 6,
      updatedAt: '2026-12-30T00:00:00Z',
      baseModels: [
        {
          id: 'private-1',
          aliases: [],
          defaults: {
            contextWindow: 2_048_000,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
            supportsImageInput: true,
          },
        },
      ],
      models: [
        {
          id: 'private-1',
          name: 'Private 1',
          modelRef: 'private-1',
          nativeApi: 'openai-completions',
          routes: [
            {
              providerId: 'demo',
              modelId: 'private-1',
              agents: ['claude-code', 'codex'],
            },
          ],
        },
      ],
    };

    const exactIdentityRegistry: ModelRegistry = {
      ...baseRegistry,
      modelIdentity: {
        families: [
          { id: 'private-base', label: 'Private Base', ids: ['private-1'] },
          { id: 'private-1214', label: 'Private 1214', ids: ['private-1-1214'] },
        ],
      },
    };

    const buildWithRegistry = (
      modelRegistry: ModelRegistry,
      models: ProviderRuntimeModelConfig[],
    ) => {
      const runtime = {
        baseUrl: 'https://demo.example/v1',
        wireProtocol: 'openai-chat' as const,
        models,
      };
      return buildUserProvider(
        {
          id: 'demo',
          name: 'Demo',
          runtimes: { 'claude-code': runtime, codex: runtime, pi: runtime },
        },
        { modelRegistry },
      );
    };

    const inheritedWithoutExactRule = buildWithRegistry(baseRegistry, [
      { id: 'private-1-1214', name: 'Private 1 1214' },
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(inheritedWithoutExactRule.models[agent]![0]).toMatchObject({
        contextWindow: 2_048_000,
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        supportsImageInput: true,
      });
    }

    const isolatedFromPublic = buildWithRegistry(exactIdentityRegistry, [
      { id: 'private-1-1214', name: 'Private 1 1214' },
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const model = isolatedFromPublic.models[agent]![0]!;
      expect(model.contextWindow, `public/${agent}`).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
      expect(model.efforts, `public/${agent}`).toEqual([]);
      expect(model.supportsImageInput, `public/${agent}`).toBeUndefined();
    }

    const isolatedFromLocal = buildWithRegistry(exactIdentityRegistry, [
      {
        id: 'private-1',
        name: 'Private 1',
        discoveredMetadata: {
          contextWindow: 2_048_000,
          efforts: ['low', 'high', 'max'],
          supportsImageInput: true,
        },
      },
      { id: 'private-1-1214', name: 'Private 1 1214' },
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const model = isolatedFromLocal.models[agent]![1]!;
      expect(model.contextWindow, `local/${agent}`).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
      expect(model.efforts, `local/${agent}`).toEqual([]);
      expect(model.supportsImageInput, `local/${agent}`).toBeUndefined();
    }

    expect(
      previousModelGenerations(
        'private-1-1214',
        ['private-1'],
        id => id,
        registryModelIdentity(exactIdentityRegistry),
      ),
    ).toEqual([]);
    const resolvedMetadata = resolveModelMetadata(
      exactIdentityRegistry,
      'demo',
      'private-1-1214',
      undefined,
      undefined,
      'claude-code',
    );
    expect(resolvedMetadata.contextWindow).toBeUndefined();
    expect(resolvedMetadata.efforts).toBeUndefined();
    expect(resolvedMetadata.supportsImageInput).toBeUndefined();

    const snapshotOfExactRegistry: ModelRegistry = {
      ...exactIdentityRegistry,
      baseModels: [
        ...exactIdentityRegistry.baseModels!,
        {
          id: 'private-1-1214',
          aliases: [],
          defaults: {
            contextWindow: 128_000,
            efforts: ['low'],
            defaultEffort: 'low',
          },
        },
      ],
      models: [
        ...exactIdentityRegistry.models,
        {
          id: 'private-1-1214',
          name: 'Private 1 1214',
          modelRef: 'private-1-1214',
          nativeApi: 'openai-completions',
          routes: [
            {
              providerId: 'demo',
              modelId: 'private-1-1214',
              agents: ['claude-code', 'codex'],
            },
          ],
        },
      ],
    };
    const snapshotOfExact = buildWithRegistry(snapshotOfExactRegistry, [
      { id: 'private-1-1214-20260101', name: 'Private 1 1214 Snapshot' },
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const model = snapshotOfExact.models[agent]![0]!;
      expect(model.contextWindow, `exact-snapshot/${agent}`).toBe(128_000);
      expect(model.efforts, `exact-snapshot/${agent}`).toEqual(['low']);
      expect(model.supportsImageInput, `exact-snapshot/${agent}`).toBeUndefined();
    }

    const bailianPreset = BUNDLED_CATALOG.presets!.find(
      candidate => candidate.id === 'aliyun-bailian-token-plan-cn',
    )!;
    const bundledRegistry = BUNDLED_CATALOG.modelRegistry!;
    const bailianExactRegistry: ModelRegistry = {
      ...bundledRegistry,
      modelIdentity: {
        ...bundledRegistry.modelIdentity,
        families: [
          ...(bundledRegistry.modelIdentity?.families ?? []),
          { id: 'custom-ds-1201', label: 'Custom DS 1201', ids: ['deepseek-v4.1-flash-1201'] },
        ],
      },
    };
    const bailianIsolated = buildUserProvider(
      {
        id: 'fixture-bailian-exact',
        name: 'Bailian Exact',
        runtimes: Object.fromEntries(
          (['claude-code', 'codex', 'pi'] as const).map(agent => [
            agent,
            {
              ...bailianPreset.runtimes[agent]!,
              catalogPresetId: 'aliyun-bailian-token-plan-cn',
              models: [{ id: 'deepseek-v4.1-flash-1201', name: 'deepseek-v4.1-flash-1201' }],
            },
          ]),
        ),
      },
      { presets: BUNDLED_CATALOG.presets, modelRegistry: bailianExactRegistry },
    );
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const model = bailianIsolated.models[agent]![0]!;
      expect(model.efforts, `bailian-exact/${agent}`).toEqual([]);
      expect(model.reasoningRequired, `bailian-exact/${agent}`).toBeUndefined();
    }
  });
});
