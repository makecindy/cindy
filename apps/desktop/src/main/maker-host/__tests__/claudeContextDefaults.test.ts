import { afterEach, describe, expect, it } from 'vitest';
import {
  BUNDLED_CATALOG, buildUserProvider, mergeDiscoveredRuntimeModels, parseModelsListResponse,
  type AgentKind, type Catalog, type CustomProviderConfig,
} from '@cindy/model-providers';
import {
  getActiveCatalog, setActiveCatalog, setAnthropicDiscoveredModels, setCustomProviderConfigs,
  setCustomProviders, setLocalCatalogOverrides, setXdGatewayModels,
} from '../active-catalog.js';
import { invocationModelRecord } from '../pi-provider-transport.js';
import { deriveAvailableModels, resolveModelDefaultContextWindow } from '../catalog-to-descriptors.js';
import { EMPTY_MODEL_CATALOG_OVERRIDES } from '../model-plane/localCatalogOverrides.js';

const agents: AgentKind[] = ['claude-code', 'codex', 'pi'];
const discovery = (fields = {}) => mergeDiscoveredRuntimeModels([], parseModelsListResponse({
  data: [{ id: 'claude-opus-5-5', context_window: 1_000_000, ...fields }],
})!);

function config(models = discovery(), id = 'custom:sub2api'): CustomProviderConfig {
  return {
    id,
    name: id,
    runtimes: Object.fromEntries(agents.map((agent) => [agent, {
      baseUrl: 'https://relay.example/v1',
      wireProtocol: 'anthropic-messages',
      models,
    }])),
  };
}

function row(agent: AgentKind, id = 'claude-opus-5-5', provider = 'custom:sub2api') {
  return getActiveCatalog().providers.find((p) => p.id === provider)!.models[agent]!.find((m) => m.id === id)!;
}

afterEach(() => {
  setAnthropicDiscoveredModels([]);
  setXdGatewayModels([]);
  setCustomProviders([]);
  setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
  setActiveCatalog(BUNDLED_CATALOG);
});

// Claude 1M models default to a 400K working context window (matching Claude Code's
// 400K auto-compact rollout) across all providers and harnesses while preserving 1M
// physical capacity in contextWindowMax. Unit tier: in-memory active catalog only.
describe('all Claude routes share the 400K daily context default', () => {
  it('defaults 1M Anthropic subscription models to 400K while keeping 200K models and 1M capacity intact', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([
      { id: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1_000_000, efforts: [], defaultEffort: null, discoveredMetadata: {} },
      { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', contextWindow: 1_000_000, efforts: [], defaultEffort: null, discoveredMetadata: {} },
      { id: 'claude-opus-4-6', name: 'Opus 4.6', contextWindow: 1_000_000, efforts: [], defaultEffort: null, discoveredMetadata: {} },
      { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', contextWindow: 1_000_000, efforts: [], defaultEffort: null, discoveredMetadata: {} },
      { id: 'claude-haiku-4-5', name: 'Haiku 4.5', contextWindow: 200_000, efforts: [], defaultEffort: null, discoveredMetadata: {} },
    ]);
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-4-6', 'claude-sonnet-4-6']) {
      expect(row('claude-code', id, 'anthropic')).toMatchObject({
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
      });
      expect(resolveModelDefaultContextWindow(getActiveCatalog(), 'claude-code', 'anthropic', id)).toBe(400_000);
    }
    expect(row('claude-code', 'claude-haiku-4-5', 'anthropic')).toMatchObject({
      contextWindow: 200_000,
      contextWindowMax: 200_000,
    });

    // ModelDescriptor must preserve contextWindowMax so Claude Code retains the [1m] wire channel.
    const descriptors = deriveAvailableModels(getActiveCatalog(), 'claude-code');
    expect(descriptors.find((d) => d.id === 'claude-opus-4-6')).toMatchObject({
      contextWindow: 400_000,
      contextWindowMax: 1_000_000,
    });
    expect(descriptors.find((d) => d.id === 'claude-haiku-4-5')).toMatchObject({
      contextWindow: 200_000,
      contextWindowMax: 200_000,
    });
  });

  it('defaults Gateway, custom API/Sub2API, third-party preset, and future Claude IDs to 400K without turning into a user edit', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXdGatewayModels([{
      id: 'anthropic/claude-opus-5-5',
      name: 'Opus 5.5',
      mode: 'chat',
      agents: ['claude-code', 'codex', 'pi'],
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    }], { authoritative: true });
    for (const agent of agents) {
      expect(row(agent, 'anthropic/claude-opus-5-5', 'xd')).toMatchObject({
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
      });
    }

    const discovered = mergeDiscoveredRuntimeModels([], parseModelsListResponse({
      data: [
        { id: 'claude-opus-5-5', context_window: 1_000_000 },
        { id: 'anthropic/claude-opus-6', context_window: 1_000_000 },
        { id: 'claude-sonnet-4-5', context_window: 200_000 },
      ],
    })!);
    const original = config(discovered);
    const before = JSON.stringify(original);
    setCustomProviderConfigs([original, {
      id: 'custom:openrouter',
      name: 'OpenRouter',
      runtimes: Object.fromEntries(agents.map((agent) => [agent, {
        catalogPresetId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        wireProtocol: 'openai-chat',
        models: mergeDiscoveredRuntimeModels([], parseModelsListResponse({
          data: [{ id: 'anthropic/claude-opus-5-5', context_length: 1_000_000 }],
        })!),
      }])),
    }]);

    for (const agent of agents) {
      expect(row(agent, 'claude-opus-5-5')).toMatchObject({ contextWindow: 400_000, contextWindowMax: 1_000_000 });
      expect(row(agent, 'claude-opus-5-5').userModelConfig?.contextWindow).toBeUndefined();
      expect(row(agent, 'claude-opus-5-5').discoveredMetadata?.contextWindow).toBe(1_000_000);
      expect(invocationModelRecord(row(agent, 'claude-opus-5-5'), 'https://relay.example/v1', 'anthropic-messages')?.contextWindow).toBe(1_000_000);
      expect(row(agent, 'anthropic/claude-opus-6')).toMatchObject({ contextWindow: 400_000, contextWindowMax: 1_000_000 });
      expect(row(agent, 'claude-sonnet-4-5').contextWindow).toBe(200_000);
      expect(row(agent, 'anthropic/claude-opus-5-5', 'custom:openrouter')).toMatchObject({
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
      });
    }
    expect(JSON.stringify(original)).toBe(before);
  });

  it('honors Anthropic subscription perAgent working defaults, explicit user windows, and local overrides, restoring 400K on reset', () => {
    const catalog = structuredClone(BUNDLED_CATALOG) as Catalog;
    const entry = catalog.modelRegistry!.models.find((m) => m.id === 'anthropic/claude-opus-5-5')!;
    entry.perAgent = { 'claude-code': { contextWindow: 600_000 } };
    setActiveCatalog(catalog);
    setAnthropicDiscoveredModels([
      { id: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1_000_000, efforts: [], defaultEffort: null, discoveredMetadata: {} },
    ]);
    expect(row('claude-code', 'claude-opus-5-5', 'anthropic')).toMatchObject({
      contextWindow: 600_000,
      contextWindowMax: 1_000_000,
    });

    // Explicit manual user config and local overrides take precedence over 400K.
    setActiveCatalog(BUNDLED_CATALOG);
    const manual = discovery().map((m) => ({ ...m, contextWindow: 1_000_000 }));
    setCustomProviderConfigs([config(manual, 'custom:pinned'), config(discovery(), 'custom:sub2api')]);
    for (const agent of agents) {
      expect(row(agent, 'claude-opus-5-5', 'custom:pinned').contextWindow).toBe(1_000_000);
      expect(row(agent, 'claude-opus-5-5', 'custom:sub2api').contextWindow).toBe(400_000);
    }

    setLocalCatalogOverrides({
      ...EMPTY_MODEL_CATALOG_OVERRIDES,
      baseModels: { 'anthropic/claude-opus-5-5': { contextWindow: 800_000 } },
    });
    for (const agent of agents) {
      expect(row(agent, 'claude-opus-5-5', 'custom:sub2api').contextWindow).toBe(800_000);
    }

    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    for (const agent of agents) {
      expect(row(agent, 'claude-opus-5-5', 'custom:sub2api')).toMatchObject({
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
      });
    }
  });

  it('leaves private namespaces and known non-Anthropic identities alone', () => {
    const catalog = structuredClone(BUNDLED_CATALOG) as Catalog;
    catalog.modelRegistry!.baseModels!.push({
      id: 'other/claude-like',
      aliases: ['claude-other'],
      defaults: { contextWindow: 1_000_000, contextWindowMax: 1_000_000 },
    });
    setActiveCatalog(catalog);
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({
      data: [
        { id: 'private/claude-opus-5-5', context_window: 1_000_000 },
        { id: 'claude-other', context_window: 1_000_000 },
      ],
    })!);
    const provider = buildUserProvider(config(models), { modelRegistry: catalog.modelRegistry });
    setCustomProviders([provider]);
    for (const agent of agents) {
      expect(row(agent, 'private/claude-opus-5-5').contextWindow).toBe(1_000_000);
      expect(row(agent, 'claude-other').contextWindow).toBe(1_000_000);
    }
  });
});
