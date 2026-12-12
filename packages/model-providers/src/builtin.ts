import { appendPiProviderPresets } from './piProviderPresets.js';
import { expandPresetModels } from './presetModels.js';
import { projectProviderMediaModels } from './providerMediaModels.js';
import catalogJson from '../catalog/providers.json' with { type: 'json' };
import modelRegistryJson from '../catalog/model-registry.json' with { type: 'json' };

import type { ModelRegistry } from './modelAccessBean.js';
import { piNativeCatalogModels } from './piNativeCatalog.js';
import type { Catalog, CatalogModel, Provider } from './types.js';

const catalogFile = catalogJson as unknown as Catalog;
const bundledModelRegistry = modelRegistryJson as unknown as ModelRegistry;

export function withVerifiedStaticWindows(provider: Provider): Provider {
  const models: Provider['models'] = {};
  let changed = false;
  for (const [agent, list] of Object.entries(provider.models) as Array<
    [keyof Provider['models'], Provider['models'][keyof Provider['models']]]
  >) {
    if (!list) continue;
    models[agent] = list.map((m) => {
      if (m.contextWindowVerified !== undefined) return m;
      changed = true;
      return { ...m, contextWindowVerified: true };
    });
  }
  return changed ? { ...provider, models } : provider;
}

const xaiRaw = catalogFile.providers.find((p) => p.id === 'xai');
if (!xaiRaw) {
  throw new Error('[model-providers] catalog/providers.json missing builtin provider "xai"');
}
if (!xaiRaw.routing.pi?.wireProtocol) {
  throw new Error('[model-providers] catalog/providers.json missing explicit xai Pi protocol');
}
const xaiFromCatalog = withVerifiedStaticWindows(xaiRaw);
const withoutPiApi = (model: CatalogModel): CatalogModel => {
  if (model.piApi === undefined) return model;
  const rest = { ...model };
  delete rest.piApi;
  return rest;
};
const xaiClaudeModels = xaiFromCatalog.models['claude-code'] ?? [];
const xaiCodexModels = xaiFromCatalog.models.codex ?? [];
const xaiPiOverrides = new Map((xaiFromCatalog.models.pi ?? []).map((model) => [model.id, model]));
const xaiPiModels = piNativeCatalogModels('xai', { group: 'grok' }).map((model) => ({
  ...model,
  ...xaiPiOverrides.get(model.id),
  id: model.id,
}));
const openAiPiModels = piNativeCatalogModels('openai-codex', {
  idPrefix: 'chatgpt/',
  group: 'gpt',
});

const XAI_PROVIDER: Provider = {
  ...xaiFromCatalog,
  agents: xaiFromCatalog.agents.includes('pi')
    ? xaiFromCatalog.agents
    : [...xaiFromCatalog.agents, 'pi'],
  routing: {
    ...xaiFromCatalog.routing,
    pi: xaiFromCatalog.routing.pi,
  },
  models: {
    ...xaiFromCatalog.models,
    'claude-code': xaiClaudeModels.map(withoutPiApi),
    codex: xaiCodexModels.map(withoutPiApi),
    pi: xaiPiModels,
  },
};

const ANTHROPIC_PROVIDER: Provider = {
  id: 'anthropic',
  name: 'Anthropic',
  source: 'builtin',
  agents: ['claude-code'],
  auth: { method: 'oauth' },
  access: { kind: 'subscription', product: 'Claude.ai' },
  titleModel: 'claude-haiku-4-5',
  routing: {
    'claude-code': {
      upstream: 'https://api.anthropic.com',
      authStrategy: 'oauth-passthrough',
    },
  },
  models: { 'claude-code': [] },
};

export function claudeSubscriptionOnlyForClaudeCode(provider: Provider): Provider {
  if (provider.id !== 'anthropic') return provider;
  const hasOtherAgents = provider.agents.some((agent) => agent !== 'claude-code');
  const hasOtherRoutes = Object.keys(provider.routing).some((agent) => agent !== 'claude-code');
  const hasOtherModels = Object.entries(provider.models).some(
    ([agent, list]) => agent !== 'claude-code' && (list?.length ?? 0) > 0,
  );
  if (!hasOtherAgents && !hasOtherRoutes && !hasOtherModels) return provider;
  return {
    ...provider,
    agents: provider.agents.filter((agent) => agent === 'claude-code'),
    routing: provider.routing['claude-code'] ? { 'claude-code': provider.routing['claude-code'] } : {},
    models: { 'claude-code': provider.models['claude-code'] ?? [] },
  };
}

const OPENAI_PROVIDER: Provider = {
  id: 'openai',
  name: 'OpenAI',
  source: 'builtin',
  agents: ['codex', 'claude-code', 'pi'],
  auth: { method: 'oauth' },
  access: { kind: 'subscription', product: 'ChatGPT' },
  titleModel: 'gpt-5.4-mini',
  routing: {
    codex: {
      upstream: 'https://chatgpt.com/backend-api/codex',
      authStrategy: 'oauth-passthrough',
      supportsResponsesCustomTools: true,
    },
    'claude-code': {
      upstream: 'https://chatgpt.com/backend-api/codex',
      authStrategy: 'oauth-passthrough',
      modelPrefixes: ['chatgpt/'],
    },
    pi: {
      upstream: 'https://chatgpt.com/backend-api/codex',
      wireProtocol: 'anthropic-messages',
      authStrategy: 'oauth-passthrough',
      modelPrefixes: ['chatgpt/'],
    },
  },
  models: { codex: [], 'claude-code': [], pi: openAiPiModels },
};

const XD_PROVIDER: Provider = {
  id: 'xd',
  name: 'XD Gateway',
  source: 'builtin',
  agents: ['claude-code', 'codex', 'pi'],
  auth: { method: 'managed' },
  access: { kind: 'managed' },
  titleModel: 'gpt-5.4-mini',
  embeddingModels: [
    { id: 'voyage/voyage-4', name: 'Voyage 4' },
    { id: 'voyage/voyage-4-large', name: 'Voyage 4 Large' },
    { id: 'voyage/voyage-context-4', name: 'Voyage Context 4' },
    { id: 'voyage/voyage-code-3', name: 'Voyage Code 3' },
    { id: 'text-embedding-3-small', name: 'OpenAI Embedding 3 Small' },
    { id: 'text-embedding-3-large', name: 'OpenAI Embedding 3 Large' },
    { id: 'gemini-embedding-2-preview', name: 'Gemini Embedding 2 (Preview)' },
  ],
  embeddingDefaults: {
    standard: 'voyage/voyage-4',
    draft: 'text-embedding-3-small',
    best: 'voyage/voyage-4-large',
  },
  routing: {
    'claude-code': {
      upstream: 'https://xd-gateway.invalid',
      authStrategy: 'gateway-key',
    },
    codex: {
      upstream: 'https://xd-gateway.invalid/v1',
      authStrategy: 'gateway-key',
      supportsResponsesCustomTools: false,
    },
    pi: {
      upstream: 'https://xd-gateway.invalid',
      authStrategy: 'gateway-key',
    },
  },
  models: { 'claude-code': [], codex: [], pi: [] },
};

const GEMINI_PROVIDER: Provider = {
  id: 'gemini',
  name: 'Google Gemini',
  source: 'builtin',
  agents: [],
  auth: { method: 'apiKey' },
  access: { kind: 'api' },
  routing: {},
  models: {},
};

export const BUILTIN_PROVIDERS: Provider[] = [
  ANTHROPIC_PROVIDER,
  OPENAI_PROVIDER,
  XAI_PROVIDER,
  XD_PROVIDER,
  GEMINI_PROVIDER,
].map((provider) => projectProviderMediaModels(provider, bundledModelRegistry, { addDeclared: true }));

export const BUNDLED_CATALOG: Catalog = {
  version: catalogFile.version,
  providers: BUILTIN_PROVIDERS,
  modelRegistry: bundledModelRegistry,
  presets: appendPiProviderPresets((catalogFile.presets ?? []).map(expandPresetModels)),
};
