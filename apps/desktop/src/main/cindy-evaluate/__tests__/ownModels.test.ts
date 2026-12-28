import { buildUserProvider, type CatalogModel, type CustomProviderConfig, type ModelDisableOverrides, type Provider } from '@cindy/model-providers';
import { beforeEach, expect, it, vi } from 'vitest';
import { listOwnDecisionModels, readOwnDecisionRouteHeaders, resolveOwnDecisionModel } from '../ownModels.js';

const mocks = vi.hoisted(() => ({
  providers: [] as Provider[],
  overrides: undefined as ModelDisableOverrides | undefined,
  credential: true,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopSelectableCatalog: () => ({ providers: mocks.providers }),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => mocks.overrides }));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({ getModelVisibilityOverride: () => undefined }));
vi.mock('../../maker-host/provider-order-store.js', () => ({ readProviderOrder: () => [] }));
vi.mock('../../utility-model/oneshotProviderUsability.js', () => ({
  hasOneshotProviderCredential: () => mocks.credential,
}));

const chat = (id: string): CatalogModel => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null });
const gpt = 'gpt-6-luna';
const legacy = 'chatgpt/gpt-6-luna';

beforeEach(() => {
  mocks.providers = [];
  mocks.overrides = undefined;
  mocks.credential = true;
});

it('deduplicates the route alias per provider and resolves older selections', () => {
  mocks.providers = [{
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex', 'claude-code', 'pi'],
    auth: { method: 'oauth', native: 'codex' }, access: { kind: 'subscription', product: 'chatgpt' },
    routing: {
      codex: { upstream: 'https://chatgpt.com', authStrategy: 'oauth-token' },
      'claude-code': { upstream: 'https://chatgpt.com', authStrategy: 'oauth-token' },
      pi: { upstream: 'https://chatgpt.com', authStrategy: 'oauth-token' },
    },
    models: { codex: [chat(gpt), chat('gpt-6.2-sol')], 'claude-code': [chat(legacy)], pi: [chat(gpt)] },
  }];
  expect(listOwnDecisionModels()).toMatchObject([
    { id: gpt, agentKind: 'codex', execution_mode: 'native', capabilities: { box: false, images: true, max_questions: 400 } },
    { id: 'gpt-6.2-sol', execution_mode: 'llm_simulated', capabilities: { box: false, images: false, max_questions: 40 } },
  ]);
  expect(resolveOwnDecisionModel(legacy, 'openai')).toMatchObject({ id: gpt, agentKind: 'codex' });
  expect(listOwnDecisionModels({ isAllowed: (_providerId, id) => id === legacy })).toMatchObject([{ id: legacy }]);
});

it.each([
  ['https://api.openai.com/v1', 'native'],
  ['https://api.openai.com.proxy.invalid/v1', 'llm_simulated'],
  ['http://api.openai.com/v1', 'llm_simulated'],
])('classifies the API-key endpoint %s by origin', (upstream, mode) => {
  mocks.providers = [{
    id: 'key', name: 'Custom', source: 'user', agents: ['codex'],
    auth: { method: 'apiKey' }, routing: { codex: { upstream, authStrategy: 'api-key-header' } },
    models: { codex: [chat(gpt)] },
  }];
  expect(listOwnDecisionModels()).toMatchObject([{ id: gpt, execution_mode: mode }]);
});

const systemOneModel = (id: string, mode = 'evaluation'): CatalogModel => ({
  ...chat(id),
  mode,
  nativeApi: 'typesafe-system-one' as unknown as CatalogModel['nativeApi'],
  userModelConfig: {
    id, name: id, mode,
    nativeApi: 'typesafe-system-one' as unknown as NonNullable<CatalogModel['userModelConfig']>['nativeApi'],
  },
});
const systemOneProvider = (): Provider => ({
  id: 'local-system-one', name: 'Local System One', source: 'user', agents: ['codex'],
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'http://127.0.0.1:18743/v1', authStrategy: 'api-key-header' } },
  models: { codex: [systemOneModel('system-one-local')] },
});

it('lists an explicitly configured System One decision model as native and resolves its endpoint', () => {
  mocks.providers = [systemOneProvider()];
  expect(listOwnDecisionModels()).toMatchObject([{
    id: 'system-one-local', provider_id: 'local-system-one', name: 'system-one-local · Local System One',
    modelName: 'system-one-local', group: 'Local System One', source: 'own', subscription: false, agentKind: 'codex',
    execution_mode: 'native', nativeAuth: 'systemone', nativeEndpoint: 'http://127.0.0.1:18743/v1/systemone',
    capabilities: { images: true, box: false, max_questions: 400 },
  }]);
  expect(resolveOwnDecisionModel('system-one-local', 'local-system-one')).toMatchObject({
    id: 'system-one-local', nativeAuth: 'systemone', nativeEndpoint: 'http://127.0.0.1:18743/v1/systemone',
  });
});

it('does not expose route headers for a no-auth System One model', () => {
  const provider = systemOneProvider();
  provider.auth = { method: 'none' };
  provider.routing.codex = {
    upstream: 'http://127.0.0.1:18743/v1', authStrategy: 'none',
    headerOverride: { Authorization: 'Bearer stale-route-key' },
  };
  mocks.providers = [provider];
  const model = resolveOwnDecisionModel('system-one-local', 'local-system-one');
  expect(model).toMatchObject({ nativeAuth: 'systemone', nativeAuthMode: 'none', nativeEndpoint: 'http://127.0.0.1:18743/v1/systemone' });
  expect(readOwnDecisionRouteHeaders(model!)).toBeUndefined();
});

it('does not treat unconfigured or non-decision models as System One native models', () => {
  const provider = systemOneProvider();
  provider.models.codex = [chat('plain-chat'), systemOneModel('wrong-type', 'chat')];
  mocks.providers = [provider];
  expect(listOwnDecisionModels()).toMatchObject([
    { id: 'plain-chat', execution_mode: 'llm_simulated' },
    { id: 'wrong-type', execution_mode: 'llm_simulated' },
  ]);
});

it('hides disabled, credential-less and unauthorized System One models', () => {
  mocks.providers = [systemOneProvider()];
  expect(listOwnDecisionModels({ isAllowed: () => false })).toEqual([]);
  mocks.overrides = { disabledModels: { 'local-system-one:system-one-local': true } };
  expect(listOwnDecisionModels()).toEqual([]);
  mocks.overrides = { disabledProviders: { 'local-system-one': true } };
  expect(listOwnDecisionModels()).toEqual([]);
  mocks.overrides = undefined;
  mocks.credential = false;
  expect(listOwnDecisionModels()).toEqual([]);
});

it('keeps the official OpenAI endpoint rule for providers without an explicit System One protocol', () => {
  mocks.providers = [{
    id: 'local-openai', name: 'Local OpenAI', source: 'user', agents: ['codex'],
    auth: { method: 'apiKey' }, routing: { codex: { upstream: 'http://127.0.0.1:18743/v1', authStrategy: 'api-key-header' } },
    models: { codex: [chat(gpt)] },
  }];
  expect(listOwnDecisionModels()).toMatchObject([{ id: gpt, execution_mode: 'llm_simulated' }]);
});

it.each([
  ['codex', 'openai-chat'],
  ['claude-code', 'openai-chat'],
] as const)('lists a System One decision model when the %s chat route uses %s', (agent, wireProtocol) => {
  mocks.providers = [buildUserProvider({
    id: 'local-system-one', name: 'Local System One', auth: { method: 'apiKey' },
    runtimes: { [agent]: { baseUrl: 'http://127.0.0.1:18743/v1', wireProtocol, models: [
      { id: 'system-one-local', name: 'System One', mode: 'evaluation', nativeApi: 'typesafe-system-one' },
    ] } },
  } as CustomProviderConfig)];
  expect(listOwnDecisionModels()).toMatchObject([{
    id: 'system-one-local', provider_id: 'local-system-one', execution_mode: 'native',
    nativeAuth: 'systemone', nativeEndpoint: 'http://127.0.0.1:18743/v1/systemone',
  }]);
});
