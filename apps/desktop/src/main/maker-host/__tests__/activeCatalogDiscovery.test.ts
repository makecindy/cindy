/**
 * active-catalog 的 discovered augment 单测 —— 验证同一份 Codex 快照同时投影原生 Codex 与
 * Claude bridge:新 id 被加入、名称/排序同源、legacy 静态 id first-wins、空/清空安全。
 *
 * 2026-07-19 统一重构后 bundled 的 openai 是动态清单供应商(零静态模型):codex 注册表
 * 快照就是清单本身;「静态 first-wins」语义只对 legacy 远端目录(仍带静态条目的 v1
 * OSS 文件)生效,用 fixture 模拟。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureProviderMediaRuntime,
  resolveProviderMediaModel,
} from '../../cindy-media/providerMediaRuntime.js';

import {
  BUNDLED_CATALOG,
  buildUserProvider,
  type AgentKind,
  type Catalog,
  type CatalogModel,
} from '@cindy/model-providers';

import {
  getActiveCatalog,
  getCindyModelContextWindow,
  getCindyModelEffortBaseline,
  setActiveCatalog,
  setAnthropicDiscoveredModels,
  setDiscoveredCodexModels,
  setXaiDiscoveredModels,
  setDiscoveredProviderMediaModels,
  setDiscoveredProviderModels,
  clearDiscoveredProviderModels,
  setCustomProviderConfigs,
  setLocalCatalogOverrides,
} from '../active-catalog.js';

function openaiIds(agent: 'claude-code' | 'codex' | 'pi'): string[] {
  const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
  return (openai?.models[agent] ?? []).map((m) => m.id);
}

const fake = (id: string, sortOrder = 16.999): CatalogModel => ({
  id,
  name: `Discovered ${id}`,
  group: 'gpt',
  sortOrder,
  contextWindow: 400000,
  efforts: ['low', 'high', 'xhigh'],
  defaultEffort: 'high',
  status: 'active',
  defaultEnabled: true,
});

/**
 * 去 registry 的 bundled 目录:本文件多数用例只验 discovery/投影**机制**,用
 * registry-free 基线隔离——registry overlay 层(显式字段压过 discovery;2026-09-27 起
 * 只作用于供应商返回的型号，不再补入账号没返回的型号)由 modelPlane.test.ts 专测。
 */
function bundledWithoutRegistry(): Catalog {
  const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
  delete catalog.modelRegistry;
  return catalog;
}

/** legacy v1 远端目录形态:openai 仍带静态 codex/bridge 条目(过渡期兼容)。 */
function legacyCatalog(): Catalog {
  const legacy = bundledWithoutRegistry();
  const openai = legacy.providers.find((p) => p.id === 'openai');
  if (!openai) throw new Error('fixture missing openai');
  openai.models.codex = [
    {
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      group: 'gpt',
      sortOrder: 20,
      contextWindow: 272000,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      status: 'active',
    },
  ];
  openai.models['claude-code'] = [
    {
      id: 'chatgpt/gpt-5.5',
      name: 'GPT-5.5 (ChatGPT 订阅)',
      group: 'gpt',
      sortOrder: 25,
      contextWindow: 123456,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      status: 'active',
    },
  ];
  return legacy;
}

describe('active-catalog discovered augment', () => {
  it('keeps a future subscription model inherited window unverified', () => {
    setActiveCatalog(structuredClone(BUNDLED_CATALOG));
    setDiscoveredCodexModels([{ ...fake('gpt-7-sol'), discoveredMetadata: {}, contextWindowVerified: false }]);
    for (const agent of ['codex', 'claude-code'] as const) {
      const models = getActiveCatalog().providers.find(provider => provider.id === 'openai')!.models[agent]!;
      const model = models.find(model => model.id === 'gpt-7-sol' || model.id === 'chatgpt/gpt-7-sol');
      expect(model?.contextWindow).toBeGreaterThan(0);
      expect(model?.contextWindowVerified).toBe(false);
    }
  });

  it('keeps Claude subscription models on Claude Code only, even when the source catalog declares Codex / Pi', () => {
    const catalog = bundledWithoutRegistry();
    const builtin = catalog.providers.find((provider) => provider.id === 'anthropic')!;
    const models = [fake('claude-sonnet-4-5'), fake('claude-sonnet-4-6')].map((model) => ({
      ...model,
      group: 'claude',
    }));
    // 远端目录形态:仍给 Claude 订阅声明 codex / pi 路由与清单。
    builtin.agents = ['claude-code', 'codex', 'pi'];
    builtin.routing = {
      ...builtin.routing,
      codex: { upstream: 'https://api.anthropic.com', authStrategy: 'provider-oauth-header' },
      pi: { upstream: 'https://api.anthropic.com', authStrategy: 'provider-oauth-header' },
    };
    builtin.models = { codex: models, 'claude-code': models, pi: models };
    setActiveCatalog({ ...catalog, providers: [builtin] });
    setAnthropicDiscoveredModels(models);
    const actual = getActiveCatalog().providers.find((provider) => provider.id === 'anthropic')!;
    expect(actual.agents).toEqual(['claude-code']);
    expect(Object.keys(actual.routing)).toEqual(['claude-code']);
    expect(actual.models['claude-code']?.map((model) => model.id)).toEqual(
      expect.arrayContaining(['claude-sonnet-4-5', 'claude-sonnet-4-6']),
    );
    expect(actual.models.codex).toBeUndefined();
    expect(actual.models.pi).toBeUndefined();
  });

  it.each([
    ['xai', 'xai', 'grok-4.5', 'grok-4.6'],
  ] as const)(
    'preserves catalog visibility without reranking builtin and independent %s accounts',
    (id, native, oldId, newId) => {
      const catalog = bundledWithoutRegistry();
      const builtin = catalog.providers.find((provider) => provider.id === id)!;
      const models = [fake(oldId), fake(newId)].map((model) => ({ ...model, group: 'grok' }));
      builtin.models = { codex: models, 'claude-code': models, pi: models };
      const account = {
        ...builtin,
        id: `${id}-second`,
        source: 'user' as const,
        auth: { method: 'oauth' as const, native },
      };
      const api = {
        ...builtin,
        id: `${id}-api`,
        source: 'user' as const,
        auth: { method: 'apiKey' as const },
      };
      setActiveCatalog({ ...catalog, providers: [builtin, account, api] });
      const actual = getActiveCatalog();
      for (const agent of ['codex', 'claude-code', 'pi'] as const) {
        const listed = (providerId: string) =>
          actual.providers.find((provider) => provider.id === providerId)!.models[agent]!;
        expect(listed(account.id).map((model) => [model.id, model.defaultEnabled])).toEqual(
          listed(builtin.id).map((model) => [model.id, model.defaultEnabled]),
        );
        for (const providerId of [builtin.id, account.id]) {
          expect(
            listed(providerId).find((model) => model.id === oldId)?.defaultEnabled,
            `${providerId}/${agent}: ${listed(providerId)
              .map((model) => model.id)
              .join(',')}`,
          ).toBe(true);
          expect(listed(providerId).find((model) => model.id === newId)?.defaultEnabled).toBe(true);
        }
        expect(listed(api.id).find((model) => model.id === oldId)?.defaultEnabled).toBe(true);
      }
    },
  );
  it('clears only the selected Grok account until the owner boundary is cleared', () => {
    const account = buildUserProvider({
      id: 'grok-second',
      name: 'Second Grok',
      auth: { method: 'oauth', native: 'xai' },
      runtimes: {},
    });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const ids = () =>
      getActiveCatalog()
        .providers.find((p) => p.id === account.id)
        ?.models.codex?.map((m) => m.id);
    setXaiDiscoveredModels([{ id: 'xai/grok-account-only' }], account.id);
    expect(ids()).toContain('xai/grok-account-only');
    setXaiDiscoveredModels(null);
    expect(ids()).toContain('xai/grok-account-only');
    setXaiDiscoveredModels(null, account.id);
    expect(ids()).not.toContain('xai/grok-account-only');
    setXaiDiscoveredModels([{ id: 'xai/grok-account-only' }], account.id);
    clearDiscoveredProviderModels();
    expect(ids()).not.toContain('xai/grok-account-only');
  });
  it('shares OpenAI protocol and Pi metadata with an independent account without sharing identity', () => {
    const account = buildUserProvider(
      {
        id: 'openai-parity',
        name: 'Separate account',
        auth: { method: 'oauth', native: 'codex' },
        runtimes: {
          codex: {
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            models: [{ id: 'gpt-5.6-luna', name: 'Luna' }],
          },
        },
      },
      { modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const catalog = getActiveCatalog();
    const selected = catalog.providers.find((p) => p.id === account.id)!;
    const original = catalog.providers.find((p) => p.id === 'openai')!;
    for (const agent of ['codex', 'claude-code', 'pi'] as const) {
      const id = agent === 'codex' ? 'gpt-5.6-luna' : 'chatgpt/gpt-5.6-luna';
      const model = selected.models[agent]?.find((m) => m.id === id);
      expect(model?.nativeApi).toBe('openai-responses');
      if (agent === 'pi') {
        const baseline = original.models.pi?.find((m) => m.id === id);
        expect(model?.contextWindow).toBe(baseline?.contextWindow);
        expect(model?.maxOutput).toBe(baseline?.maxOutput);
        expect(model?.cost).toEqual(baseline?.cost);
        expect(model?.defaultEffort).toBe(baseline?.defaultEffort);
      }
    }
    expect(selected.id).toBe('openai-parity');
    expect(selected.auth).toEqual({ method: 'oauth', native: 'codex' });
  });

  it('独立 ChatGPT 账号同样按账号返回顺序排，不被 Registry sortOrder 改写', () => {
    // Registry 里 Luna 排在 Sol 前；账号按 Sol、Luna 返回。
    const account = buildUserProvider(
      {
        id: 'openai-order',
        name: 'Separate account',
        auth: { method: 'oauth', native: 'codex' },
        runtimes: {
          codex: {
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            models: [
              { id: 'gpt-5.6-sol', name: 'Sol' },
              { id: 'gpt-5.6-luna', name: 'Luna' },
            ],
          },
        },
      },
      { modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const selected = getActiveCatalog().providers.find((p) => p.id === account.id)!;
    const ids = (selected.models.codex ?? []).map((m) => m.id);
    expect(ids.indexOf('gpt-5.6-sol')).toBe(0);
    expect(ids.indexOf('gpt-5.6-luna')).toBe(1);
  });
  afterEach(() => {
    // 复位全局状态,避免测试间串扰
    setActiveCatalog(BUNDLED_CATALOG);
    setCustomProviderConfigs([]);
    setLocalCatalogOverrides({ version: 1, additions: {}, patches: {} });
    clearDiscoveredProviderModels();
    setDiscoveredCodexModels([]);
    setAnthropicDiscoveredModels([]);
    setXaiDiscoveredModels(null);
    setDiscoveredProviderMediaModels('xai', null);
    configureProviderMediaRuntime({
      listModels: () => [],
      listVideoModels: () => [],
      invoke: async () => ({ buffer: Buffer.alloc(0), mimeType: 'image/png' }),
    });
  });

  it('projects explicit image-input declarations into custom media runtime modalities', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const config = (supportsImageInput?: boolean, input: ('text' | 'image')[] = ['text']) => ({
      id: 'custom-image',
      name: 'Custom image provider',
      auth: { method: 'apiKey' as const },
      runtimes: {
        pi: {
          baseUrl: 'https://image.example.invalid/v1',
          imageApi: 'openai-images' as const,
          models: [{
            id: 'image-model',
            name: 'Image model',
            mode: 'image_generation' as const,
            modalities: { input, output: ['image'] as ('text' | 'image' | 'video')[] },
            ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
          }],
        },
      },
    });
    const mediaModel = () => getActiveCatalog().providers.find((provider) => provider.id === 'custom-image')
      ?.imageModels?.find((model) => model.id === 'image-model');

    setCustomProviderConfigs([config(true)]);
    expect(mediaModel()?.modalities?.input).toEqual(['text', 'image']);
    setCustomProviderConfigs([config(false, ['text', 'image'])]);
    expect(mediaModel()?.modalities?.input).toEqual(['text']);
    setCustomProviderConfigs([config(undefined, ['text', 'image'])]);
    // Undeclared reveals the exact authored media input modalities.
    expect(mediaModel()?.modalities?.input).toEqual(['text', 'image']);
  });

  it('projects image-input declarations into custom video media modalities', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const config = (
      supportsImageInput?: boolean,
      input: ('text' | 'image' | 'video')[] = ['text'],
    ) => ({
      id: 'custom-video',
      name: 'Custom video provider',
      auth: { method: 'apiKey' as const },
      runtimes: {
        pi: {
          baseUrl: 'https://video.example.invalid/v1',
          videoApi: 'xai-videos' as const,
          models: [{
            id: 'video-model',
            name: 'Video model',
            mode: 'video_generation' as const,
            modalities: { input, output: ['video'] as ('text' | 'image' | 'video')[] },
            ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
          }],
        },
      },
    });
    const mediaModel = () => getActiveCatalog().providers.find((provider) => provider.id === 'custom-video')
      ?.videoModels?.find((model) => model.id === 'video-model');

    setCustomProviderConfigs([config(true)]);
    expect(mediaModel()?.modalities).toEqual({
      input: ['text', 'image'],
      output: ['video'],
    });
    setCustomProviderConfigs([config(false, ['text', 'image', 'video'])]);
    expect(mediaModel()?.modalities).toEqual({
      input: ['text', 'video'],
      output: ['video'],
    });
    setCustomProviderConfigs([config(undefined, ['text', 'image', 'video'])]);
    expect(mediaModel()?.modalities).toEqual({
      input: ['text', 'image', 'video'],
      output: ['video'],
    });
  });

  it('preserves public media modalities when projecting a custom image-input declaration', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setLocalCatalogOverrides({
      version: 1,
      additions: {},
      patches: {},
      baseModels: {
        'openai/gpt-image-2': {
          modalities: { input: ['text', 'image', 'video'], output: ['image', 'text'] },
        },
      },
    });
    const config = (supportsImageInput?: boolean) => ({
      id: 'custom-image',
      name: 'Custom image provider',
      auth: { method: 'apiKey' as const },
      runtimes: { pi: {
        baseUrl: 'https://image.example.invalid/v1',
        imageApi: 'openai-images' as const,
        models: [{ id: 'openai/gpt-image-2', name: 'GPT Image 2', mode: 'image_generation' as const,
          ...(supportsImageInput !== undefined ? { supportsImageInput } : {}) }],
      } },
    });

    const mediaModel = () => getActiveCatalog().providers.find(provider => provider.id === 'custom-image')
      ?.imageModels?.find(model => model.id === 'openai/gpt-image-2');
    setCustomProviderConfigs([config(true)]);
    expect(mediaModel()?.modalities).toEqual({
      input: ['text', 'image', 'video'],
      output: ['image', 'text'],
    });
    setCustomProviderConfigs([config(false)]);
    expect(mediaModel()?.modalities).toEqual({
      input: ['text', 'video'],
      output: ['image', 'text'],
    });
    setCustomProviderConfigs([config()]);
    expect(mediaModel()?.modalities).toEqual({
      input: ['text', 'image', 'video'],
      output: ['image', 'text'],
    });
  });

  // Test value
  // - Production entry and observable result: getActiveCatalog projects image modalities consumed by media execution.
  // - Bug basis: PR #6333 review P1; a lower-priority supportsImageInput must not override a higher-priority local modality patch.
  // - Existing coverage gap: prior cases covered public modalities versus user declarations, not a local patch over that declaration.
  // - Minimal failure input: one custom media model with supportsImageInput=false and a local patch explicitly listing image input.
  // - Tier: unit; in-memory catalog and override state, no Electron or external process.
  it('keeps higher-priority local media modalities over a lower-priority image-input declaration', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setLocalCatalogOverrides({
      version: 1,
      additions: {},
      patches: {
        'custom-image:openai/gpt-image-2': {
          base: { modalities: { input: ['text', 'image', 'video'], output: ['image', 'text'] } },
        },
      },
    });
    setCustomProviderConfigs([{
      id: 'custom-image',
      name: 'Custom image provider',
      auth: { method: 'apiKey' },
      runtimes: { pi: {
        baseUrl: 'https://image.example.invalid/v1',
        imageApi: 'openai-images',
        models: [{ id: 'openai/gpt-image-2', name: 'GPT Image 2', mode: 'image_generation', supportsImageInput: false }],
      } },
    }]);

    const mediaModel = getActiveCatalog().providers.find((provider) => provider.id === 'custom-image')
      ?.imageModels?.find((model) => model.id === 'openai/gpt-image-2');
    expect(mediaModel?.modalities).toEqual({
      input: ['text', 'image', 'video'],
      output: ['image', 'text'],
    });
  });

  // Test value
  // - Production entry and observable result: getActiveCatalog feeds Pi media execution from imageModels.
  // - Bug basis: PR #6333 review P1; a Codex-only local patch must not alter a Pi media route.
  // - Existing coverage gap: prior cases tested patch precedence but not patch.agents harness scope.
  // - Minimal failure input: a Pi image model with image input enabled and a Codex-scoped false patch.
  // - Tier: unit; in-memory custom provider and local override state.
  it('does not apply a local media patch outside its agent scope', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setLocalCatalogOverrides({
      version: 1,
      additions: {},
      patches: {
        'custom-image:image-model': {
          agents: ['codex'],
          base: { supportsImageInput: false },
        },
      },
    });
    setCustomProviderConfigs([{
      id: 'custom-image',
      name: 'Custom image provider',
      auth: { method: 'apiKey' },
      runtimes: { pi: {
        baseUrl: 'https://image.example.invalid/v1',
        imageApi: 'openai-images',
        models: [{ id: 'image-model', name: 'Image model', mode: 'image_generation', supportsImageInput: true }],
      } },
    }]);

    const mediaModel = getActiveCatalog().providers.find((provider) => provider.id === 'custom-image')
      ?.imageModels?.find((model) => model.id === 'image-model');
    expect(mediaModel?.sourceAgent).toBe('pi');
    expect(mediaModel?.modalities?.input).toContain('image');
  });

  // Test value
  // - Production entry and observable result: per-agent image-input overrides project into the media catalog.
  // - Bug basis: PR #6333 review P2; an input declaration must affect image media calls as well as chat models.
  // - Existing coverage gap: declarations stored in provider config were tested, but the settings override layer was not.
  // - Minimal failure input: one Pi image model with text-only modalities and an in-scope local supportsImageInput=true patch.
  // - Tier: unit; real active catalog projection with in-memory configuration and override state.
  it('projects a scoped local image-input override into the matching media model', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setLocalCatalogOverrides({
      version: 1,
      additions: {},
      patches: {
        'custom-image:image-model': {
          agents: ['pi'],
          base: { supportsImageInput: true },
        },
      },
    });
    setCustomProviderConfigs([{
      id: 'custom-image',
      name: 'Custom image provider',
      auth: { method: 'apiKey' },
      runtimes: { pi: {
        baseUrl: 'https://image.example.invalid/v1',
        imageApi: 'openai-images',
        models: [{
          id: 'image-model',
          name: 'Image model',
          mode: 'image_generation',
          modalities: { input: ['text'], output: ['image'] },
        }],
      } },
    }]);

    const mediaModel = getActiveCatalog().providers.find((provider) => provider.id === 'custom-image')
      ?.imageModels?.find((model) => model.id === 'image-model');
    expect(mediaModel?.sourceAgent).toBe('pi');
    expect(mediaModel?.modalities?.input).toContain('image');
  });

  // Test value
  // - Production entry and observable result: getActiveCatalog projection is consumed by the provider media resolver.
  // - Bug basis: PR #6333 review P1; matching perAgent metadata outranks the base patch and provider declaration.
  // - Existing coverage gap: the settings override base and agent scope were covered, but per-agent field precedence was not.
  // - Minimal failure input: Pi image model declares false while the matching local perAgent.pi override says true.
  // - Tier: unit; active catalog and media runtime are in-memory, with no Electron or external process.
  it('honors matching per-agent image overrides in the media resolver', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setLocalCatalogOverrides({
      version: 1,
      additions: {},
      patches: {
        'custom-image:image-model': {
          agents: ['pi'],
          base: { supportsImageInput: false },
          perAgent: { pi: { supportsImageInput: true } },
        },
      },
    });
    setCustomProviderConfigs([{
      id: 'custom-image',
      name: 'Custom image provider',
      auth: { method: 'apiKey' },
      runtimes: { pi: {
        baseUrl: 'https://image.example.invalid/v1',
        imageApi: 'openai-images',
        models: [{
          id: 'image-model',
          name: 'Image model',
          mode: 'image_generation',
          supportsImageInput: false,
          modalities: { input: ['text', 'image'], output: ['image'] },
        }],
      } },
    }]);

    const projected = getActiveCatalog().providers.find((provider) => provider.id === 'custom-image')
      ?.imageModels?.find((model) => model.id === 'image-model');
    expect(projected?.modalities?.input).toContain('image');
    configureProviderMediaRuntime({
      listModels: () => projected ? [{
        id: projected.id,
        name: projected.name,
        providerId: 'custom-image',
        mode: 'image_generation',
        modalities: projected.modalities ?? { input: [], output: ['image'] },
      }] : [],
      listVideoModels: () => [],
      invoke: async () => ({ buffer: Buffer.alloc(0), mimeType: 'image/png' }),
    });
    expect(resolveProviderMediaModel('custom-image', 'image-model', 'image.edit')).toMatchObject({
      id: 'image-model',
      providerId: 'custom-image',
    });
  });

  it('keeps native subscription maxima through Registry refresh and Claude projection', () => {
    for (const window of [272000, 400000]) {
      const catalog = structuredClone(BUNDLED_CATALOG);
      const entry = catalog.modelRegistry!.models.find(
        (model) => model.id === 'openai/gpt-6-astra',
      )!;
      entry.contextWindow = window;
      catalog.modelRegistry!.updatedAt = `2099-01-01T00:00:0${window === 272000 ? 1 : 2}.000Z`;
      setActiveCatalog(catalog, { authorityCatalog: catalog });
      setDiscoveredCodexModels([
        {
          ...fake('gpt-6-astra'),
          contextWindow: 272000,
          contextWindowMax: 872000,
          contextWindowVerified: true,
          supportsImageInput: false,
          supportsFastMode: false,
        },
      ]);
      const openai = getActiveCatalog().providers.find((provider) => provider.id === 'openai')!;
      for (const agent of ['codex', 'claude-code'] as const) {
        expect(
          openai.models[agent]!.find((model) => model.id.endsWith('gpt-6-astra')),
        ).toMatchObject({
          contextWindow: 272000,
          contextWindowMax: 872000,
          supportsImageInput: false,
          supportsFastMode: false,
        });
      }
      // Independent Pi metadata does not acquire Codex-only native limits.
      expect(
        openai.models.pi!.find((model) => model.id.endsWith('gpt-6-astra'))?.contextWindowMax,
      ).not.toBe(872000);
    }
  });

  it('keeps account Ultrafast capability through the active Codex catalog and clears it on refresh', () => {
    setActiveCatalog(bundledWithoutRegistry(), { authorityCatalog: bundledWithoutRegistry() });
    const model = { ...fake('gpt-6-astra'), supportsFastMode: true, supportsUltrafastMode: true };
    setDiscoveredCodexModels([model], { source: 'list' });
    const native = () => getActiveCatalog().providers.find(p => p.id === 'openai')!.models.codex!.find(m => m.id === model.id);
    expect(native()?.supportsUltrafastMode).toBe(true);
    const provider = getActiveCatalog().providers.find(p => p.id === 'openai')!;
    for (const agent of ['claude-code', 'pi'] as const) {
      expect(provider.models[agent]?.some(m => m.supportsUltrafastMode)).not.toBe(true);
    }
    setDiscoveredCodexModels([{ ...model, supportsUltrafastMode: false }], { source: 'list' });
    expect(native()?.supportsUltrafastMode).toBe(false);
  });

  it('partial live lists retain cached metadata, replace membership, and respect auth clearing', () => {
    setActiveCatalog(bundledWithoutRegistry(), { authorityCatalog: bundledWithoutRegistry() });
    const cached = {
      ...fake('gpt-99'),
      contextWindow: 200000,
      contextWindowMax: 900000,
      contextWindowVerified: true,
      supportsImageInput: false,
      supportsFastMode: true,
    };
    setDiscoveredCodexModels([cached, fake('gpt-removed')]);
    const live = {
      ...fake('gpt-99'),
      contextWindow: 272000,
      supportsFastMode: false,
      discoveredMetadata: { supportsFastMode: false },
    };
    setDiscoveredCodexModels([live, fake('gpt-new')], { source: 'list' });
    const models = () =>
      getActiveCatalog().providers.find((provider) => provider.id === 'openai')!.models.codex!;
    expect(models().map((model) => model.id)).not.toContain('gpt-removed');
    expect(models().find((model) => model.id === 'gpt-99')).toMatchObject({
      contextWindow: 200000,
      contextWindowMax: 900000,
      supportsImageInput: false,
      supportsFastMode: false,
      discoveredMetadata: {
        contextWindow: 200000,
        supportsImageInput: false,
        supportsFastMode: false,
      },
    });
    setDiscoveredCodexModels([]);
    setDiscoveredCodexModels([live], { source: 'list' });
    const afterAuth = models().find((model) => model.id === 'gpt-99')!;
    expect(afterAuth.contextWindow).toBe(272000);
    expect(afterAuth.contextWindowMax).toBeUndefined();
    expect(afterAuth.supportsImageInput).toBeUndefined();
  });

  it('adds newly discovered ChatGPT models to all three Harnesses', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([fake('gpt-5.7')]);
    expect(openaiIds('codex')).toContain('gpt-5.7');
    expect(openaiIds('claude-code')).toContain('chatgpt/gpt-5.7');
    expect(openaiIds('pi')).toContain('chatgpt/gpt-5.7');
  });

  it.each(['builtin', 'independent'] as const)(
    'never projects a discovered Claude model into the %s account Pi catalog',
    (kind) => {
      const catalog = bundledWithoutRegistry();
      const providerId = kind === 'builtin' ? 'anthropic' : 'claude-second';
      if (kind === 'independent') {
        catalog.providers.push(
          buildUserProvider({
            id: providerId,
            name: 'Second Claude',
            auth: { method: 'oauth', native: 'claude' },
            runtimes: {},
          }),
        );
      }
      setActiveCatalog(catalog);
      const discovered = { ...fake('claude-new'), group: 'anthropic' };
      if (kind === 'builtin') setAnthropicDiscoveredModels([discovered]);
      else setDiscoveredProviderModels(providerId, 'claude-code', [discovered]);
      const provider = getActiveCatalog().providers.find((p) => p.id === providerId)!;
      expect(provider.models.pi ?? []).toEqual([]);
      expect(provider.models.codex ?? []).toEqual([]);
      if (kind === 'independent') {
        // 独立 Claude 账号已停用:不向任何 agent 提供模型。
        expect(provider.agents).toEqual([]);
      }
    },
  );

  it('missing Pi declarations use fallback but explicit empty lists remove public Pi membership', () => {
    const expected = openaiIds('pi');
    const omitted = bundledWithoutRegistry();
    delete omitted.providers.find((provider) => provider.id === 'openai')!.models.pi;
    setActiveCatalog(omitted, { authorityCatalog: omitted });
    expect(openaiIds('pi')).toEqual(expected);

    const empty = bundledWithoutRegistry();
    empty.providers.find((provider) => provider.id === 'openai')!.models.pi = [];
    setActiveCatalog(empty, { authorityCatalog: empty });
    setDiscoveredCodexModels([fake('gpt-new')]);
    expect(openaiIds('pi')).toEqual([]);
  });

  it('明确的服务端 Pi 条目直接叠加本地目录，不依赖 Codex discovery', () => {
    const catalog = bundledWithoutRegistry();
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    openai.models.pi = [
      {
        ...fake('chatgpt/gpt-5.7'),
        piApi: 'openai-responses',
      },
    ];
    setActiveCatalog(catalog, { authorityCatalog: catalog });
    const projected = getActiveCatalog()
      .providers.find((provider) => provider.id === 'openai')
      ?.models.pi?.find((candidate) => candidate.id === 'chatgpt/gpt-5.7');
    expect(projected).toMatchObject({
      id: 'chatgpt/gpt-5.7',
      piApi: 'openai-responses',
      contextWindow: 272_000,
      contextWindowMax: 400_000,
    });
  });

  it('SuperGrok fallback keeps namespaced roots but projects bare Pi ids', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.agents).toContain('pi');
    expect(xai?.routing.pi?.upstream).toBe('https://api.x.ai/v1');
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')?.piApi).toBe(
      'openai-responses',
    );
    expect(xai?.models.pi?.map((model) => model.id)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const id = agent === 'pi' ? 'grok-4.7' : 'xai/grok-4.7';
      expect(xai?.models[agent]?.find((model) => model.id === id)).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });
    }
    expect(xai?.models.pi).not.toEqual(xai?.models['claude-code']);
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.3')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
  });

  it('xAI discovery snapshot defines Claude/Codex membership, keeps Pi independent and projects canonical ids per harness', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([{ id: 'xai/grok-4.5' }, { id: 'xai/grok-4.6' }]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    // 非空账号快照即 Claude/Codex 成员:Registry 只给返回的型号补资料，不补 grok-4.7 等。
    expect(xai?.models['claude-code']?.map((model) => model.id)).toEqual([
      'xai/grok-4.5',
      'xai/grok-4.6',
    ]);
    expect(xai?.models.codex?.map((model) => model.id)).toEqual(['xai/grok-4.5', 'xai/grok-4.6']);
    // Pi 名单逻辑不变:随包 Pi 声明 + 账号新型号。
    expect(xai?.models.pi?.map((model) => model.id)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ]);
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.7')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      contextWindow: 500_000,
      supportsImageInput: true,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
    });
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
    });
  });

  it('adds a newly discovered Grok model to Pi without a bundled model or public declaration', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    // Keep the discovery fixture independent of future bundled model releases.
    const modelId = 'grok-discovery-only';
    const models = () => getActiveCatalog().providers.find((p) => p.id === 'xai')!.models.pi!;
    expect(models().some((model) => model.id === modelId)).toBe(false);
    setXaiDiscoveredModels([
      {
        id: `xai/${modelId}`,
        name: 'Discovered Grok',
        contextWindow: 500_000,
        maxOutput: 64_000,
        efforts: ['xhigh', 'high', 'medium', 'low'],
        defaultEffort: 'high',
      },
    ]);
    expect(models().find((model) => model.id === modelId)).toMatchObject({
      name: 'Discovered Grok',
      contextWindow: 500_000,
      maxOutput: 64_000,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      piApi: 'openai-responses',
    });
    setXaiDiscoveredModels(null);
    expect(models().some((model) => model.id === modelId)).toBe(false);
  });

  it('keeps discovered Pi models scoped to their Grok account', () => {
    const account = buildUserProvider({
      id: 'grok-second',
      name: 'Second Grok',
      auth: { method: 'oauth', native: 'xai' },
      runtimes: {},
    });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    setXaiDiscoveredModels([{ id: 'xai/grok-account-only' }], account.id);
    const models = (id: string) =>
      getActiveCatalog().providers.find((p) => p.id === id)!.models.pi!;
    expect(models(account.id).some((model) => model.id === 'grok-account-only')).toBe(true);
    expect(models('xai').some((model) => model.id === 'grok-account-only')).toBe(false);
    setXaiDiscoveredModels(null, account.id);
    expect(models(account.id).some((model) => model.id === 'grok-account-only')).toBe(false);
  });

  it('does not revive explicit empty or retired Pi declarations from account discovery', () => {
    const catalog = bundledWithoutRegistry();
    const xai = catalog.providers.find((p) => p.id === 'xai')!;
    xai.models.pi = [{ ...fake('grok-4.7'), status: 'retired', piApi: 'openai-responses' }];
    setActiveCatalog(catalog, { authorityCatalog: catalog });
    setXaiDiscoveredModels([{ id: 'xai/grok-4.7' }]);
    expect(getActiveCatalog().providers.find((p) => p.id === 'xai')!.models.pi![0]?.status).toBe(
      'retired',
    );
    const empty = structuredClone(catalog);
    empty.providers.find((p) => p.id === 'xai')!.models.pi = [];
    setActiveCatalog(empty, { authorityCatalog: empty });
    expect(getActiveCatalog().providers.find((p) => p.id === 'xai')!.models.pi).toEqual([]);
  });

  it('uses explicit SuperGrok capabilities across all three Harnesses', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    // 同一账号的实报能力覆盖三个 Harness 的目录默认。
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
  });

  it('does not union the official Grok 4.6 ladder onto other SuperGrok models', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.5', efforts: ['low'], defaultEffort: 'low' },
      { id: 'xai/grok-4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.5')).toMatchObject({
      efforts: ['low'],
      defaultEffort: 'low',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.5')).toMatchObject({
      efforts: ['low'],
      defaultEffort: 'low',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
  });

  it('SuperGrok discovery 下发降序档位时目录吐规范升序(Grok 4.5 滑轴反向回归)', () => {
    // 降序数组此前只有 Grok 4.6 经 mergeKnownXaiEfforts 顺带归一,其余条目原样透传 ——
    // 滑杆按下标画轴,4.5 的轴整条反向(Chris 2026-08-19 实测)。合并层现在对所有 xAI
    // 条目统一 canonicalEffortOrder;本用例模拟旧降序磁盘缓存直进合并层的形态。
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.5', efforts: ['high', 'medium', 'low'], defaultEffort: 'high' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
  });

  it('uses the shared model default before the SuperGrok recommendation', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
      { id: 'xai/grok-4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
  });

  it('empty xAI discovery is treated as no snapshot and cannot erase server-declared models', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels(null);
    const withoutSnapshot = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    setXaiDiscoveredModels([]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    // 成功但为空的快照与「尚无快照」同路:静态兼容成员 + Registry 实体化，不是权威空清单。
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(xai?.models[agent]).toEqual(withoutSnapshot?.models[agent]);
    }
    for (const agent of ['claude-code', 'codex'] as const) {
      expect(xai?.models[agent]?.map((model) => model.id)).toContain('xai/grok-4.6');
    }
    expect(xai?.models.pi?.map((model) => model.id)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const id = agent === 'pi' ? 'grok-4.7' : 'xai/grok-4.7';
      expect(xai?.models[agent]?.find((model) => model.id === id)).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });
    }
  });

  it('非空 xAI 账号快照只含 grok-4.7 时 Registry 独有的 Grok 型号不补入', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels(null);
    const staticIds = getActiveCatalog()
      .providers.find((provider) => provider.id === 'xai')
      ?.models.codex?.map((model) => model.id);
    // 前提:无快照时静态/Registry 路径确实有别的 Grok 型号。
    expect(staticIds).toEqual(expect.arrayContaining(['xai/grok-4.7', 'xai/grok-4.6']));

    setXaiDiscoveredModels([{ id: 'xai/grok-4.7' }]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    for (const agent of ['claude-code', 'codex'] as const) {
      expect(xai?.models[agent]?.map((model) => model.id)).toEqual(['xai/grok-4.7']);
      // Registry 仍为返回的型号补资料。
      expect(xai?.models[agent]?.[0]).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });
    }
  });

  it('xAI 媒体发现按官方存在性收敛，实报资料覆盖目录默认', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [
        { id: 'xai/grok-imagine-image', name: 'Remote Rename Must Not Win' },
        { id: 'xai/future-image', name: 'Future Image' },
      ],
      videoModels: [{ id: 'xai/future-video', name: 'Future Video' }],
    });
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.imageModels).toContainEqual(
      expect.objectContaining({
        id: 'xai/grok-imagine-image',
        name: 'Remote Rename Must Not Win',
        mode: 'image_generation',
      }),
    );
    expect(xai?.imageModels).toContainEqual(
      expect.objectContaining({ id: 'xai/future-image', name: 'Future Image' }),
    );
    expect(xai?.videoModels).toContainEqual(
      expect.objectContaining({ id: 'xai/future-video', name: 'Future Video' }),
    );
    expect(xai?.imageModels?.some((model) => model.id === 'xai/grok-imagine-image-quality')).toBe(
      false,
    );
    expect(xai?.videoModels?.some((model) => model.id === 'xai/grok-imagine-video')).toBe(false);
  });

  it('xAI 媒体发现不复活远端显式空清单', () => {
    const catalog = bundledWithoutRegistry();
    const xai = catalog.providers.find((provider) => provider.id === 'xai');
    if (!xai) throw new Error('fixture missing xai');
    xai.imageModels = [];
    xai.videoModels = [];
    setActiveCatalog(catalog);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [{ id: 'xai/future-image', name: 'Future Image' }],
      videoModels: [{ id: 'xai/future-video', name: 'Future Video' }],
    });
    const active = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(active?.imageModels).toEqual([]);
    expect(active?.videoModels).toEqual([]);
  });

  it('xAI 媒体分类型更新时保留另一类上次成功快照', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [{ id: 'xai/first-image', name: 'First Image' }],
      videoModels: [{ id: 'xai/first-video', name: 'First Video' }],
    });
    setDiscoveredProviderMediaModels('xai', {
      videoModels: [{ id: 'xai/second-video', name: 'Second Video' }],
    });
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.imageModels).toEqual([
      { id: 'xai/first-image', name: 'First Image', discoveredMetadata: { name: 'First Image' } },
    ]);
    expect(xai?.videoModels).toEqual([
      {
        id: 'xai/second-video',
        name: 'Second Video',
        discoveredMetadata: { name: 'Second Video' },
      },
    ]);
  });

  it('xAI 官方成功返回空清单时清掉该类旧型号', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [],
      videoModels: [],
    });
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.imageModels).toEqual([]);
    expect(xai?.videoModels).toEqual([]);
  });

  it('bridge 投影保留上游声明的 max/ultra,由实际通道能力控制传参', () => {
    setActiveCatalog(bundledWithoutRegistry());
    setDiscoveredCodexModels([
      {
        ...fake('gpt-5.6-sol', 17),
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        defaultEffort: 'ultra',
      },
    ]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const codex = (openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.6-sol');
    const bridge = (openai?.models['claude-code'] ?? []).find(
      (m) => m.id === 'chatgpt/gpt-5.6-sol',
    );
    // codex 侧完整保留(该模型确实支持 max/ultra)。
    expect(codex?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(codex?.defaultEffort).toBe('ultra');
    // bridge 已支持按模型能力传参，无需在目录层丢弃高档。
    expect(bridge?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(bridge?.defaultEffort).toBe('ultra');
  });

  it('动态清单契约:注册表快照即清单本身(bundled 零静态,快照全量呈现)', () => {
    setActiveCatalog(bundledWithoutRegistry());
    const piBeforeDiscovery = openaiIds('pi');
    setDiscoveredCodexModels([fake('gpt-5.7', 17), fake('gpt-5.5', 20)]);
    expect(openaiIds('codex')).toEqual(['gpt-5.7', 'gpt-5.5']);
    expect(openaiIds('claude-code')).toEqual(['chatgpt/gpt-5.7', 'chatgpt/gpt-5.5']);
    // Pi 成员来自 Pi 目录并补上账号新型号；顺序与 Codex 共用账号顺序，目录独有的接在后面。
    expect(openaiIds('pi')).toEqual([
      'chatgpt/gpt-5.7',
      'chatgpt/gpt-5.5',
      ...piBeforeDiscovery.filter((id) => id !== 'chatgpt/gpt-5.5'),
    ]);
    // 动态快照决定存在性，且明确返回的运行时能力高于 registry 基线。
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    expect((openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.5')?.contextWindow).toBe(
      272000,
    );
  });

  it('legacy v1 远端目录的静态段被忽略(清单来源唯一化:注册表快照就是全部)', () => {
    setActiveCatalog(legacyCatalog());
    setDiscoveredCodexModels([fake('gpt-5.5')]);
    const ids = openaiIds('codex');
    expect(ids).toEqual(['gpt-5.5']);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const m55 = (openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.5');
    // 动态快照决定存在性和明确能力；legacy 静态条目不复活。
    expect(m55).toMatchObject({ contextWindow: 272000, contextWindowMax: 400000 });
  });

  it('paired projection 使用同一纯名称和 sortOrder,且按 sortOrder 稳定排序', () => {
    setActiveCatalog(bundledWithoutRegistry());
    setDiscoveredCodexModels([fake('gpt-5.8', 18), fake('gpt-5.7', 17)]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const codex = (openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.7');
    const bridge = (openai?.models['claude-code'] ?? []).find((m) => m.id === 'chatgpt/gpt-5.7');
    expect(bridge?.name).toBe(codex?.name);
    expect(bridge?.sortOrder).toBe(codex?.sortOrder);
    expect(bridge?.name).not.toContain('订阅');

    // sortOrder 17 的 5.7 排在 18 的 5.8 之前(与注入顺序无关)。
    expect(openaiIds('codex')).toEqual(['gpt-5.7', 'gpt-5.8']);
    expect(openaiIds('claude-code')).toEqual(['chatgpt/gpt-5.7', 'chatgpt/gpt-5.8']);
  });

  it('legacy v1 远端目录 + 空 discovered → openai 两个 tab 都为空(静态 bridge 不复活)', () => {
    setActiveCatalog(legacyCatalog());
    setDiscoveredCodexModels([]);
    expect(openaiIds('codex')).toEqual([]);
    expect(openaiIds('claude-code')).toEqual([]);
  });

  it('bridge tab 默认隐藏策略:chatgpt/gpt-5.4(-mini)默认收起,其余继承 codex 侧可见性', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([fake('gpt-5.5', 20), fake('gpt-5.4', 21), fake('gpt-5.4-mini', 22)]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const cc = openai?.models['claude-code'] ?? [];
    expect(cc.find((m) => m.id === 'chatgpt/gpt-5.4')?.defaultEnabled).toBe(false);
    expect(cc.find((m) => m.id === 'chatgpt/gpt-5.4-mini')?.defaultEnabled).toBe(false);
    expect(cc.find((m) => m.id === 'chatgpt/gpt-5.5')?.defaultEnabled).toBe(false);
  });

  it('空 discovered + bundled 零静态 → openai 两个 tab 都为空(不用假数据冒充)', () => {
    setActiveCatalog(bundledWithoutRegistry());
    setDiscoveredCodexModels([]);
    expect(openaiIds('codex')).toEqual([]);
    expect(openaiIds('claude-code')).toEqual([]);
  });

  it('随包 Registry + 空账号清单 → Codex root 与 chatgpt bridge 都为空(Registry 不补型号)', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([]);
    expect(openaiIds('codex')).toEqual([]);
    expect(openaiIds('claude-code')).toEqual([]);
  });

  it('消费端变体 chatgpt/gpt-5.6-sol[1m] 只在账号返回上游 gpt-5.6-sol 时出现', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([fake('gpt-5.6-sol', 1), fake('gpt-5.5', 2)]);
    expect(openaiIds('codex')).toEqual(['gpt-5.6-sol', 'gpt-5.5']);
    expect(openaiIds('claude-code')).toEqual(
      expect.arrayContaining(['chatgpt/gpt-5.6-sol', 'chatgpt/gpt-5.6-sol[1m]']),
    );
    // 变体不进 canonical Codex root。
    expect(openaiIds('codex')).not.toContain('gpt-5.6-sol[1m]');

    setDiscoveredCodexModels([fake('gpt-5.5', 2)]);
    expect(openaiIds('codex')).toEqual(['gpt-5.5']);
    expect(openaiIds('claude-code')).toEqual(['chatgpt/gpt-5.5']);
  });
});

/** anthropic 发现条目 fixture(模拟订阅通道返回的家族级命名 + 捕获序 sortOrder)。 */
const anthro = (id: string, name: string, sortOrder: number): CatalogModel => ({
  id,
  name,
  group: 'anthropic',
  sortOrder,
  contextWindow: 1_000_000,
  efforts: ['low', 'medium', 'high'],
  defaultEffort: 'high',
  status: 'active',
});

function anthropicList(agent: AgentKind = 'claude-code'): CatalogModel[] {
  const p = getActiveCatalog().providers.find((x) => x.id === 'anthropic');
  return p?.models[agent] ?? [];
}

function withAnthropicRegistry(models: NonNullable<Catalog['modelRegistry']>['models']): Catalog {
  const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
  catalog.modelRegistry = {
    schemaVersion: 1,
    updatedAt: '2026-07-31T00:00:00.000Z',
    models,
  };
  return catalog;
}

describe('anthropic 发现条目的 modelRegistry 元数据基线', () => {
  afterEach(() => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([]);
  });

  it('供应商显式名称优先，缺项继承公共名称；顺序以账号为准，目录独有的型号不补入', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([
      anthro('claude-opus-5', 'Claude Opus 5', 0),
      anthro('claude-sonnet-5', 'Claude Sonnet 5', 1),
      anthro('claude-fable-5', 'Claude Fable 5', 2),
      anthro('claude-opus-4-8', 'Claude Opus 4.8', 3),
      anthro('claude-opus-4-7', 'Claude Opus 4.7', 4),
      anthro('claude-sonnet-4-6', 'Claude Sonnet 4.6', 5),
      anthro('claude-opus-4-6', 'Claude Opus 4.6', 6),
      anthro('claude-opus-4-5', 'Claude Opus 4.5', 7),
      anthro('claude-haiku-4-5', 'Claude Haiku 4.5', 8),
      anthro('claude-sonnet-4-5', 'Claude Sonnet 4.5', 9),
    ]);
    expect(anthropicList().map((m) => [m.id, m.name])).toEqual([
      ['claude-opus-5', 'Claude Opus 5'],
      ['claude-sonnet-5', 'Claude Sonnet 5'],
      ['claude-fable-5', 'Claude Fable 5'],
      ['claude-opus-4-8', 'Claude Opus 4.8'],
      ['claude-opus-4-7', 'Claude Opus 4.7'],
      ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
      ['claude-opus-4-6', 'Claude Opus 4.6'],
      ['claude-opus-4-5', 'Claude Opus 4.5'],
      ['claude-haiku-4-5', 'Claude Haiku 4.5'],
      ['claude-sonnet-4-5', 'Claude Sonnet 4.5'],
    ]);
    // Registry 独有的 claude-opus-5-5 / claude-fable-5-1 / claude-mythos-5 账号没返回，不出现。
    expect(anthropicList().map((m) => m.sortOrder)).toEqual([...Array(10).keys()]);
    expect(
      anthropicList('claude-code')
        .filter((model) => model.defaultEnabled !== false)
        .map((model) => model.id)
        .sort(),
    ).toEqual(['claude-haiku-4-5', 'claude-sonnet-5']);
    // Claude 订阅只供 Claude Code:不投影 Codex bridge,也不给 Pi。
    expect(anthropicList('codex')).toEqual([]);
    expect(anthropicList('pi')).toEqual([]);
    expect(
      Object.fromEntries(
        [
          'claude-fable-5',
          'claude-opus-5',
          'claude-opus-4-8',
          'claude-opus-4-7',
          'claude-opus-4-6',
          'claude-opus-4-5',
          'claude-sonnet-5',
          'claude-sonnet-4-6',
          'claude-sonnet-4-5',
          'claude-haiku-4-5',
        ].map((id) => [id, getCindyModelEffortBaseline(id)]),
      ),
    ).toEqual({
      'claude-fable-5': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
      'claude-opus-5': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
      'claude-opus-4-8': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
      'claude-opus-4-7': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
      'claude-opus-4-6': {
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'medium',
      },
      'claude-opus-4-5': {
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      'claude-sonnet-5': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
      'claude-sonnet-4-6': {
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'medium',
      },
      'claude-sonnet-4-5': {
        efforts: [],
        defaultEffort: null,
      },
      'claude-haiku-4-5': {
        efforts: [],
        defaultEffort: null,
      },
    });
    expect(anthropicList().find((m) => m.id === 'claude-opus-4-5')?.defaultEnabled).toBe(false);
    expect(anthropicList().find((m) => m.id === 'claude-sonnet-4-5')?.defaultEnabled).toBe(false);
  });

  it('随包 Registry 下 SDK 只返回 claude-fable-5-1 时清单只有它；未发现时为空', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([]);
    expect(anthropicList()).toEqual([]);

    setAnthropicDiscoveredModels([anthro('claude-fable-5-1', 'Claude Fable 5.1', 0)]);
    // Registry 登记的 claude-fable-5 / claude-mythos-5 等账号没返回，不补入。
    expect(anthropicList().map((m) => m.id)).toEqual(['claude-fable-5-1']);
    expect(anthropicList('codex')).toEqual([]);
    expect(anthropicList('pi')).toEqual([]);
  });

  it('registry 显式字段压过 discovery(2026-08-02 优先级收敛);未登记条目保留上游原值', () => {
    setActiveCatalog(
      withAnthropicRegistry([
        {
          id: 'anthropic/claude-known',
          name: 'Known Pro',
          defaultEnabled: false,
          contextWindow: 123,
          efforts: ['max'],
          defaultEffort: 'max',
          routes: [
            {
              providerId: 'anthropic',
              modelId: 'claude-known',
              agents: ['claude-code'],
            },
          ],
        },
      ]),
    );
    setAnthropicDiscoveredModels([
      anthro('claude-known', 'known raw', 0),
      anthro('claude-unknown', 'Unknown Raw', 1),
    ]);
    const known = anthropicList().find((m) => m.id === 'claude-known');
    // 旧契约「上游显式能力优先」已反转:local > registry 显式 > discovery 显式。
    // registry 是策展权威,能力字段在场即胜出;discovery 降为可用性证据层。
    expect(known).toMatchObject({
      name: 'Known Pro',
      defaultEnabled: false,
      contextWindow: 123,
      contextWindowVerified: true,
      efforts: ['max'],
      defaultEffort: 'max',
    });
    expect(getCindyModelEffortBaseline('claude-known')).toEqual({
      efforts: ['max'],
      defaultEffort: 'max',
    });
    expect(getCindyModelContextWindow('claude-known')).toBe(123);
    expect(anthropicList().find((m) => m.id === 'claude-unknown')?.name).toBe('Unknown Raw');
  });

  it('远端 registry 是完整快照,不会与 bundled 按字段暗中合并', () => {
    setActiveCatalog(
      withAnthropicRegistry([
        {
          id: 'anthropic/claude-sonnet-4-5',
          name: 'Remote Sonnet 4.5',
          routes: [
            {
              providerId: 'anthropic',
              modelId: 'claude-sonnet-4-5',
              agents: ['claude-code'],
            },
          ],
        },
      ]),
    );
    setAnthropicDiscoveredModels([
      anthro('claude-sonnet-4-5', 'Sonnet Raw', 0),
      anthro('claude-opus-5', 'Opus Raw', 1),
    ]);

    expect(anthropicList().find((m) => m.id === 'claude-sonnet-4-5')?.name).toBe(
      'Remote Sonnet 4.5',
    );
    expect(getCindyModelContextWindow('claude-sonnet-4-5')).toBeNull();
    expect(getCindyModelEffortBaseline('claude-sonnet-4-5')).toBeNull();
    expect(getCindyModelContextWindow('claude-opus-5')).toBeNull();
    expect(getCindyModelEffortBaseline('claude-opus-5')).toBeNull();
  });

  it('active 目录未携带 registry 时不存在旁路元数据回落', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    delete catalog.modelRegistry;
    setActiveCatalog(catalog);
    setAnthropicDiscoveredModels([anthro('claude-fable-5', 'Fable Raw', 0)]);

    expect(anthropicList()[0]?.name).toBe('Fable Raw');
    expect(getCindyModelContextWindow('claude-fable-5')).toBeNull();
    expect(getCindyModelEffortBaseline('claude-fable-5')).toBeNull();
  });
});
