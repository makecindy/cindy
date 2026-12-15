import { describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';

import {
  GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE,
  GHOST_VIDEO_RATIOS,
  GHOST_VIDEO_REF_MODES,
} from '../../../../shared/ghost.js';
import { GATEWAY_VIDEO_MODELS } from '../../types.js';
import { VideoProviderRegistry } from '../registry.js';
import { submitAndAwaitVideo } from '../run.js';
import {
  createSeedance25Provider,
  createSeedanceProvider,
} from '../providers/seedance.js';
import { createHappyhorseProvider } from '../providers/happyhorse.js';
import { createXaiVideoProviders } from '../providers/xai.js';

function buildXdRegistry(): VideoProviderRegistry {
  const registry = new VideoProviderRegistry();
  const stub = { baseUrl: 'https://example.invalid', getApiKey: () => null };
  registry.register(createSeedanceProvider(stub));
  registry.register(createSeedance25Provider(stub));
  registry.register(createHappyhorseProvider(stub));
  return registry;
}

function buildFullRegistry(fetchImplementation?: typeof fetch): VideoProviderRegistry {
  const registry = buildXdRegistry();
  const providers = createXaiVideoProviders({
    modelAliases: BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xai')?.videoModels?.map((model) => model.id),
    hasOAuthLogin: () => true,
    getAccessToken: async () => 'test-token',
    getCredentialGeneration: () => 1,
    getOwnerScopeKey: () => 'owner-a',
    isOwnerBoundaryPending: () => false,
    fetchImplementation,
  });
  for (const provider of providers) registry.register(provider, 'xai');
  return registry;
}

describe('GATEWAY_VIDEO_MODELS ↔ provider alias 同源', () => {
  it('常量里的每个 id 都能在真实 provider 注册表里解析', () => {
    const registry = buildXdRegistry();
    for (const m of GATEWAY_VIDEO_MODELS) {
      expect(() => registry.resolveByAlias(m.id), m.id).not.toThrow();
    }
  });

  it('常量首项 = 注册序首别名(出厂默认对齐)', () => {
    const registry = buildXdRegistry();
    expect(GATEWAY_VIDEO_MODELS[0].id).toBe(registry.collectAllAliases()[0].alias);
  });

  it('常量无遗漏:注册表的全部别名都在常量里(下拉/白名单不缺项)', () => {
    const registry = buildXdRegistry();
    const constantIds = new Set<string>(GATEWAY_VIDEO_MODELS.map((m) => m.id));
    for (const a of registry.collectAllAliases()) {
      expect(constantIds.has(a.alias), a.alias).toBe(true);
    }
  });
});

describe('providers.json 视频清单 ↔ 完整 provider registry 同源', () => {
  it('keeps classic xAI single-image capabilities when 1.5 is in the same catalog', () => {
    const registry = buildFullRegistry();
    expect(registry.resolveByAlias('xai/grok-imagine-video').provider.capabilities.maxImagesByRefMode)
      .toEqual({ first_and_last_frame: 1 });
    expect(registry.resolveByAlias('xai/grok-imagine-video-1.5').provider.capabilities.maxImagesByRefMode)
      .toEqual({ first_and_last_frame: 2, reference_image: 9 });
  });

  it.each([
    ['first_and_last_frame', 2, 'supports at most 1'],
    ['reference_image', 1, 'does not support refMode'],
  ] as const)('rejects classic %s with %i images at the runner entry', async (refMode, count, error) => {
    const doFetch = vi.fn<typeof fetch>();
    const registry = buildFullRegistry(doFetch);
    await expect(submitAndAwaitVideo(registry, { alias: 'xai/grok-imagine-video', prompt: 'move', refMode,
      imageDataUris: Array.from({ length: count }, () => 'data:image/png;base64,AAAA') })).rejects.toThrow(error);
    expect(doFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['xai/grok-imagine-video', 'first_and_last_frame', 1],
    ['xai/grok-imagine-video-1.5', 'first_and_last_frame', 2],
    ['xai/grok-imagine-video-1.5', 'reference_image', 9],
  ] as const)('generates through the registered %s runner with %s and %i images', async (alias, refMode, count) => {
    const bytes = Buffer.from('00000010667479706d70343200000000', 'hex');
    const doFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ request_id: 'task' }))
      .mockResolvedValueOnce(Response.json({ status: 'done', video: { url: 'https://vidgen.x.ai/task.mp4' } }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'video/mp4' } }));
    const registry = buildFullRegistry(doFetch);
    const result = await submitAndAwaitVideo(registry, { alias, prompt: 'move', refMode,
      imageDataUris: Array.from({ length: count }, () => 'data:image/png;base64,AAAA') });
    expect(result).toMatchObject({ buffer: bytes, mimeType: 'video/mp4', modelUsed: alias.slice('xai/'.length) });
    expect(doFetch).toHaveBeenCalledTimes(3);
  });

  it('xAI 目录中的每个视频型号都有客户端执行通道', () => {
    const registry = buildFullRegistry();
    const xai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xai');
    expect(xai?.videoModels?.length).toBeGreaterThan(0);
    for (const model of xai?.videoModels ?? []) {
      expect(registry.hasAlias(model.id), model.id).toBe(true);
    }
  });
});

describe('参考图张数上界 ↔ provider capabilities 同源', () => {
  it('协议层上界 ≥ 各 provider 的实际上限(调高 provider 忘改协议层就在这炸)', () => {
    const registry = buildFullRegistry();
    const union = registry.collectUnionParams().maxImagesUpperBoundByRefMode;
    for (const [mode, providerMax] of Object.entries(union)) {
      const protocolMax =
        GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE[
          mode as keyof typeof GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE
        ];
      expect(protocolMax, `refMode '${mode}' 缺协议层上界`).toBeDefined();
      expect(
        protocolMax,
        `refMode '${mode}':provider 支持 ${providerMax} 张,协议层粗筛却只放 ${protocolMax} 张`,
      ).toBeGreaterThanOrEqual(providerMax as number);
    }
  });

  it('provider 不得声明协议层不认识的 refMode(否则插件永远传不进来)', () => {
    const registry = buildFullRegistry();
    const known = new Set<string>(GHOST_VIDEO_REF_MODES);
    const union = registry.collectUnionParams().maxImagesUpperBoundByRefMode;
    for (const mode of Object.keys(union)) {
      expect(known.has(mode), `provider 声明了协议层没有的 refMode '${mode}'`).toBe(true);
    }
  });
});

describe('画幅值域 ↔ 协议层枚举同源', () => {
  it('每个 alias 报出的画幅都在协议层枚举内(公布了插件也传不进来)', () => {
    const registry = buildFullRegistry();
    const known = new Set<string>(GHOST_VIDEO_RATIOS);
    for (const { alias } of registry.collectAllAliases()) {
      const caps = registry.resolveByAlias(alias).provider.capabilities;
      for (const ratio of caps.supportedRatios) {
        expect(
          known.has(ratio),
          `型号 '${alias}' 公布了协议层没有的画幅 '${ratio}':插件按 capabilities ` +
            `显式提交会被 cindySlot 粗筛拒掉,而话术报的还是协议层那几档。` +
            `只想当默认值就放 defaults.ratio,别放 supportedRatios。`,
        ).toBe(true);
      }
    }
  });
});
