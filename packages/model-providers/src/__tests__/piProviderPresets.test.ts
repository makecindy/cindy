import { createHash } from 'node:crypto';
import { BUNDLED_CATALOG } from '../builtin.js';
import { sourceProviderForPreset } from '../providerPresetIdentity.js';
import { describe, expect, it } from 'vitest';
import { appendPiProviderPresets } from '../piProviderPresets.js';
import { PROVIDER_MODEL_CATALOG } from '../providerModelCatalog.js';
import { buildUserProvider } from '../user-provider.js';
import { modelProtocolComparison } from '../modelProtocol.js';

const nativeApis: Record<string, Record<string, string>> = {
  openrouter: { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  deepseek: { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  'moonshot-kimi-code': { codex: 'openai-responses' },
  'minimax-global': { codex: 'openai-responses' },
  'minimax-cn': { codex: 'openai-responses' },
  'moonshot-kimi-global': { 'claude-code': 'anthropic-messages' },
  'moonshot-kimi-cn': { 'claude-code': 'anthropic-messages' },
  'aliyun-bailian-token-plan-cn': { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  'vercel-ai-gateway': { codex: 'openai-responses' },
  'xiaomi-mimo-api-cn': { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  'xiaomi-mimo-token-plan-cn': { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  'zai-coding-plan-global': { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  'zhipu-coding-plan-cn': { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
  baseten: { 'claude-code': 'anthropic-messages' },
  groq: { codex: 'openai-responses' },
  huggingface: { codex: 'openai-responses' },
  fireworks: { 'claude-code': 'anthropic-messages', codex: 'openai-responses' },
};
const generated = appendPiProviderPresets([]);
describe('Pi supplier connection import', () => {
  it.each(generated.filter(p => p.id !== 'nous'))('projects $id models into all three harnesses with their actual API and metadata', preset => {
    const provider = buildUserProvider({ id: preset.id, name: preset.name, runtimes: Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, { ...runtime, catalogPresetId: preset.id }])) }, { presets: generated });
    const source = sourceProviderForPreset(preset.id);
    const rows = PROVIDER_MODEL_CATALOG.providers[source].filter(row => preset.runtimes.pi!.models.some(model => model.id === row.id));
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(provider.models[agent], `${preset.id}/${agent}`).toHaveLength(rows.length);
      rows.forEach((row, index) => {
        const kimiCode = preset.id === 'moonshot-kimi-code';
        const codingWindow = kimiCode && ['k3', 'k3-256k'].includes(row.id);
        const kimiPlatformK3 = preset.id.startsWith('moonshot-kimi-') && !kimiCode && agent === 'codex' && /^kimi-k3/.test(row.id);
        const bailianDeepSeekCc = preset.id === 'aliyun-bailian-token-plan-cn' && agent === 'claude-code'
          && ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214'].includes(row.id);
        expect(provider.models[agent]![index], `${preset.id}/${agent}/${row.id}`).toMatchObject({
          id: row.id, api: kimiPlatformK3 ? 'openai-responses' : bailianDeepSeekCc ? 'openai-completions' : nativeApis[preset.id]?.[agent] ?? row.execution.pi.api,
          ...(agent === 'pi' ? { piApi: row.execution.pi.api } : {}),
          ...(row.contextWindow === undefined ? {} : { contextWindow: codingWindow ? 262144 : row.contextWindow }),
          ...(row.maxOutput === undefined ? {} : { maxOutput: codingWindow ? 262144 : row.maxOutput }),
          ...(row.supportsImageInput === undefined ? {} : { supportsImageInput: row.supportsImageInput }),
        });
      });
    }
  });
  it('keeps the model-specific routes of mixed-protocol suppliers', () => {
    const preset = generated.find(p => p.id === 'fireworks')!;
    const rows = PROVIDER_MODEL_CATALOG.providers.fireworks;
    for (const row of rows) {
      const model = preset.runtimes.pi!.models.find(m => m.id === row.id)!;
      expect(model.route?.baseUrl ?? preset.runtimes.pi!.baseUrl).toBe(row.upstream);
      expect(model.piApi).toBe(row.execution.pi.api);
    }
    expect(preset.runtimes['claude-code']!.models.every(m => rows.some(r => r.id === m.id && ['anthropic-messages', 'openai-completions', 'openai-responses'].includes(r.execution.pi.api)))).toBe(true);
  });
  it('does not turn the standard catalog into automatic recommendations', () => {
    expect(generated.length).toBeGreaterThan(10);
    for (const preset of generated) for (const runtime of Object.values(preset.runtimes)) {
      expect(runtime!.models.every(m => m.defaultEnabled === false)).toBe(true);
    }
  });
  it('preserves maintained connections and distinct regional subscriptions', () => {
    const original = generated.find(p => p.id === 'groq')!;
    expect(appendPiProviderPresets([original]).filter(p => p.id === 'groq')).toEqual([original]);
    const individual = generated.find(p => p.id === 'qwen-token-plan-individual')!;
    expect(individual.runtimes.pi!.baseUrl).toContain('ap-southeast-1');
    expect(individual.runtimes.pi!.models).toHaveLength(PROVIDER_MODEL_CATALOG.providers['qwen-token-plan-individual'].length);
  });
});

it('selects a direct Messages endpoint for a Messages model and carries its context limit', () => {
  const presets = appendPiProviderPresets([{ id: 'test-gateway', name: 'Test', runtimes: {
    'claude-code': { baseUrl: 'https://gateway.example/v1', wireProtocol: 'openai-chat', models: [{ id: 'model', name: 'Model', contextWindow: 32000 }] },
    codex: { baseUrl: 'https://gateway.example/v1', wireProtocol: 'openai-responses', models: [{ id: 'model', name: 'Model', contextWindow: 64000 }] },
    pi: { baseUrl: 'https://gateway.example/anthropic', wireProtocol: 'anthropic-messages', models: [{ id: 'model', name: 'Model', contextWindow: 128000 }] },
  } }]);
  const preset = presets.find(p => p.id === 'test-gateway')!;
  const provider = buildUserProvider({ id: 'test', name: 'Test', runtimes: preset.runtimes }, { modelRegistry: {
    schemaVersion: 5, updatedAt: '2026-09-13T00:00:00Z', models: [{
      id: 'model', name: 'Model', nativeApi: 'anthropic-messages',
      routes: [{ providerId: 'test', modelId: 'model', agents: ['claude-code', 'codex'] }],
    }],
  } });
  expect(provider.models['claude-code']![0]).toMatchObject({ api: 'anthropic-messages', contextWindow: 128000, defaultEnabled: true, route: { baseUrl: 'https://gateway.example/anthropic' } });
  expect(provider.models.codex![0]).toMatchObject({ contextWindow: 64000, defaultEnabled: true });
  expect(modelProtocolComparison(provider, { codex: provider.models.codex![0] }).forAgent('codex')).toMatchObject({
    outbound: 'openai-responses', mode: 'matching', localConversion: false,
  });
  expect(provider.models.pi![0].defaultEnabled).toBe(true);
});

it('preserves the serialized bundled preset projection', () => {
  expect(createHash('sha256').update(JSON.stringify(BUNDLED_CATALOG.presets)).digest('hex'))
    .toBe('7f6a519d70f181045d6a9807801a9872608efc2c7bfbf61c17283a8888da7704');
});

const baseUrl = 'https://example.org/v1';
const model = { id: 'duplicate', name: 'Original', api: 'openai-completions' } as const;

it.each([
  [baseUrl, 'https://example.org/v2', 'same', 'openai-responses'],
  [baseUrl, baseUrl, 'different', 'openai-completions'],
  [baseUrl, 'https://other.example/v1', 'same', 'openai-completions'],
  ['invalid', 'invalid', 'same', 'openai-completions'],
  ['invalid', 'bad', 'same', 'openai-completions'],
])('selects the first sibling only for compatible origins and headers (%s, %s, %s)', (url, siblingUrl, key, expected) => {
  const [preset] = appendPiProviderPresets([{
    id: 'fixture', name: 'Fixture', runtimes: {
      codex: { baseUrl: url, headers: { key: 'same' }, models: [model] },
      pi: { baseUrl: siblingUrl, headers: { key }, models: [{ ...model, api: 'openai-responses' }, model] },
    },
  }]);
  expect(preset.runtimes.codex?.models[0].api).toBe(expected);
});

it.each(['opencode', 'opencode-go', 'google'])('updates only unique same-origin rows for %s', source => {
  const providers = PROVIDER_MODEL_CATALOG.providers;
  const previous = providers[source];
  const row = { ...model, upstream: baseUrl, execution: { pi: { api: 'openai-responses' } } };
  try {
    providers[source] = [row, row, { ...row, id: 'unique', upstream: 'bad' },
      { ...row, id: 'unique', upstream: 'https://example.org/v2' }, { ...row, id: 'invalid', upstream: 'bad' }];
    const [preset] = appendPiProviderPresets([{
      id: source === 'google' ? 'google-gemini-api' : source, name: source,
      runtimes: { pi: { baseUrl, models: [model, { ...model, id: 'unique' }] } },
    }]);
    expect(preset.runtimes.pi?.models).toMatchObject([
      { id: 'duplicate', api: 'openai-completions' },
      { id: 'unique', piApi: 'openai-responses', route: { baseUrl: 'https://example.org/v2' } },
    ]);
  } finally {
    providers[source] = previous;
  }
});

it('indexes unrelated routes once and observes in-place changes on the next preset expansion', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const original = registry.models;
  const profile = registry.interfaceProfiles![0];
  const routes = [{ providerId: profile.providerId, modelId: 'fixture-model', agents: [], interfaces: [] }];
  let reads = 0;
  const unrelated = { id: 'other', name: 'Other', get routes() { reads += 1; return []; } };
  const expand = () => appendPiProviderPresets([{
    id: profile.providerId, name: 'Fixture', runtimes: {
      pi: { baseUrl: profile.baseUrl, models: [{ id: 'fixture-model', name: 'Fixture' }] },
    },
  }])[0].runtimes.pi!.models[0];
  try {
    registry.models = [unrelated, { id: 'fixture', name: 'Fixture', routes }];
    expect(expand().interfaceUnavailable).toBe(true);
    expect(reads).toBe(1);
    routes.pop();
    expect(expand().interfaceUnavailable).toBeUndefined();
    expect(reads).toBe(2);
  } finally {
    registry.models = original;
  }
});
