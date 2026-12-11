import type { CatalogModel, Provider } from '@cindy/model-providers';
import { beforeEach, expect, it, vi } from 'vitest';
import { listOwnDecisionModels, resolveOwnDecisionModel } from '../ownModels.js';

const mocks = vi.hoisted(() => ({ providers: [] as Provider[] }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopSelectableCatalog: () => ({ providers: mocks.providers }),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => undefined }));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({ getModelVisibilityOverride: () => undefined }));
vi.mock('../../maker-host/provider-order-store.js', () => ({ readProviderOrder: () => [] }));
vi.mock('../../utility-model/oneshotProviderUsability.js', () => ({ hasOneshotProviderCredential: () => true }));

const chat = (id: string): CatalogModel => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null });
const gpt = 'gpt-6-luna';
const legacy = 'chatgpt/gpt-6-luna';

beforeEach(() => {
  mocks.providers = [];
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
