/**
 * cindySlot.test.ts — cindy 槽代办单测(纯 DI,无 Electron)。
 * 覆盖:载荷校验、卡槽资格审(未声明 cindy 槽即拒)、happy path 记账链路、
 * 生成失败折叠为结构化拒绝、每意识在途单数闸门、模型白名单、
 * 改图(归属校验/指纹形状/张数上限)、寄存(#784:能力详单、魔数验型、
 * 单次上限、频控令牌桶、配额硬顶、撤回幂等、不进产物账)。
 */

import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importPickedFiles } from '../pickedFiles.js';

import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { getActiveCatalog, setActiveCatalog, setOpenAiImagesApiKeyConfigured } from '../../maker-host/active-catalog.js';
import { deriveCindyMediaConfig } from '../cindyMediaCatalog.js';

import { formatSessionOneshotReferenceContext, GhostCindySlot, type CindySlotDeps } from '../cindySlot';
import { GhostPipeDispatcher } from '../pipeDispatcher';
import { sniffMediaMime } from '../../cindy-media/sniffMediaMime';
import { probeImageSize } from '../imageProbe.js';
import type { LegacyMediaResult } from '../../cindy-media/legacyMediaInvocation.js';
import {
  GHOST_CINDY_DEPOSIT_BURST,
  GHOST_CINDY_DEPOSIT_MAX_BYTES,
  GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
  GHOST_CINDY_EMBED_TIMEOUT_MS,
} from '../../../shared/ghost';
import type { InstalledGhost } from '../../../shared/ghost';

function fakeGhost(
  overrides: {
    enabled?: boolean;
    cindy?: boolean;
    model?: {
      image?: string[];
      video?: string[];
      media?: string[];
      text?: string[];
      embed?: string[];
      models?: string[];
      search?: string[];
      oneshotModel?: string;
    } | null;
  } = {},
): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id: 'art',
      name: '画图',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [{ name: 'gen_image', description: '生成图片' }],
      // null = 模拟老包缺详单;undefined = 默认全能力(image + video + media)。
      ...(overrides.cindy === false || overrides.model === null
        ? {}
        : {
            cindy:
              overrides.model ?? {
                image: ['generate', 'edit'],
                video: ['generate', 'edit'],
                media: ['deposit'],
              },
          }),
    },
    dir: '/fake/brain/art',
    approval: { state: 'approved', revision: 'test-revision' },
    enabled: overrides.enabled ?? true,
  } as InstalledGhost;
}

type MediaFixture = {
  buffer: Uint8Array; mimeType: string;
  videoParams?: LegacyMediaResult['videoParams'];
};
type FixtureParams = {
  prompt: string; model: string; providerId?: string; imagePaths?: string[];
  aspectRatio?: string; refMode?: string; duration?: number;
  resolution?: string; ratio?: string; fps?: number; audio?: boolean;
};
type FixtureDeps = Partial<CindySlotDeps> & {
  generateImage?: (params: FixtureParams) => Promise<MediaFixture>;
  editImage?: (params: FixtureParams) => Promise<MediaFixture>;
  generateVideo?: (params: FixtureParams) => Promise<MediaFixture>;
  editVideo?: (params: FixtureParams) => Promise<MediaFixture>;
};

function makeSlot(overrides: FixtureDeps = {}): {
  slot: GhostCindySlot;
  generateImage: ReturnType<typeof vi.fn>;
  editImage: ReturnType<typeof vi.fn>;
  generateVideo: ReturnType<typeof vi.fn>;
  editVideo: ReturnType<typeof vi.fn>;
  resolveOwnedMedia: ReturnType<typeof vi.fn>;
  getImageConfig: ReturnType<typeof vi.fn>;
  getVideoConfig: ReturnType<typeof vi.fn>;
  videoCapabilities: ReturnType<typeof vi.fn>;
  saveGhostMedia: ReturnType<typeof vi.fn>;
  sniffDepositMime: ReturnType<typeof vi.fn>;
  depositMedia: ReturnType<typeof vi.fn>;
  depositUsageBytes: ReturnType<typeof vi.fn>;
  releaseDeposit: ReturnType<typeof vi.fn>;
  searchWeb: ReturnType<typeof vi.fn>;
  claimPipeCall: ReturnType<typeof vi.fn>;
  settlePipeCallClaim: ReturnType<typeof vi.fn>;
} {
  const generateImage = vi.fn(async () => ({
    buffer: new Uint8Array([1, 2, 3]),
    mimeType: 'image/png',
  }));
  const editImage = vi.fn(async () => ({
    buffer: new Uint8Array([4, 5, 6]),
    mimeType: 'image/png',
  }));
  const generateVideo = vi.fn(async () => ({
    buffer: new Uint8Array([7, 8, 9]),
    mimeType: 'video/mp4',
    videoParams: { durationSeconds: 4, resolution: '720p', ratio: '16:9', fps: 24 },
  }));
  const editVideo = vi.fn(async () => ({
    buffer: new Uint8Array([10, 11]),
    mimeType: 'video/mp4',
    videoParams: { durationSeconds: 4, resolution: '720p', ratio: '16:9', fps: 24 },
  }));
  // 按型号能力校验的数据源:仿 seedance 的支持集(时长 4/6/8/10,无 5 秒)。
  const videoCapabilities = vi.fn((model: string) =>
    model.startsWith('seedance')
      ? {
          durations: [4, 6, 8, 10],
          resolutions: ['480p', '720p', '1080p'],
          ratios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
          fps: [24],
          maxImagesByRefMode: { first_and_last_frame: 2, reference_image: 9 },
          supportsAudio: true,
        }
      : null,
  );
  const imageCapabilities = vi.fn(() => null);
  const resolveOwnedMedia = vi.fn(async (_ghostId: string, hash: string) => ({
    absPath: `/disk/${hash}.png`, url: `cindy-media://blobs/${hash}.png`,
  }));
  const getImageConfig = vi.fn(() => ({
    models: [
    { id: 'gpt-image-2', label: 'GPT Image 2' },
    { id: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image' },
    { id: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image' },
    ],
    defaults: { standard: 'gpt-image-2', draft: 'gemini-3.1-flash-image', best: 'gpt-image-2' },
  }));
  const getVideoConfig = vi.fn(() => ({
    models: [
      { id: 'seedance-fast', label: 'Seedance 快速' },
      { id: 'seedance-pro', label: 'Seedance Pro' },
    ],
    defaults: { standard: 'seedance-fast', draft: 'seedance-fast', best: 'seedance-pro' },
  }));
  const saveGhostMedia = vi.fn(async () => ({
    url: 'cindy-media://blobs/abc.png',
    hash: 'a'.repeat(64),
    ext: '.png',
  }));
  // 寄存三件套的缺省替身:真实魔数识别(不放水,类型判定的真行为要被测到),
  // 落仓/配额/撤回用可控假件。
  const sniffDepositMime = vi.fn((buffer: Uint8Array) => sniffMediaMime(buffer));
  const depositMedia = vi.fn(
    async (params: { buffer: Uint8Array; mimeType: string }) => ({
      url: 'cindy-media://blobs/dep.png',
      hash: 'd'.repeat(64),
      ext: '.png',
      bytes: params.buffer.byteLength,
      deduplicated: false,
    }),
  );
  const depositUsageBytes = vi.fn(async () => 0);
  const releaseDeposit = vi.fn(async () => true);
  const searchWeb = vi.fn(async () => ({
    ok: true as const,
    results: [
      {
        title: 'Cindy',
        url: 'https://example.test/cindy',
        snippet: 'Search result',
      },
    ],
    requestId: 'search-call-1',
  }));
  const claimPipeCall = vi.fn(() => true);
  const settlePipeCallClaim = vi.fn(() => true);
  const slot = new GhostCindySlot({
    getGhost: () => fakeGhost(),
    getOwnerScopeKey: () => 'cloud:test-owner:1',
    isOwnerBoundaryPending: () => false,
    // Provider byte fixtures stand in for Core. Slot itself now consumes only
    // already-ingested references; retain the old parameter/permission assertions.
    invokeMedia: async (request) => {
      const params: FixtureParams = {
        prompt: request.prompt, model: request.model,
        ...(request.providerId ? { providerId: request.providerId } : {}),
        ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
        ...(request.kind.startsWith('edit_') ? { imagePaths: request.imagePaths } : {}),
        ...(request.refMode ? { refMode: request.refMode } : {}),
      };
      for (const key of ['duration', 'resolution', 'ratio', 'fps', 'audio'] as const) {
        if (request[key] !== undefined) Object.assign(params, { [key]: request[key] });
      }
      const generators = {
        gen_image: overrides.generateImage ?? generateImage,
        edit_image: overrides.editImage ?? editImage,
        gen_video: overrides.generateVideo ?? generateVideo,
        edit_video: overrides.editVideo ?? editVideo,
      };
      const generated = await generators[request.kind](params);
      const dims = request.kind.endsWith('image') ? probeImageSize(generated.buffer) : null;
      return {
        url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png',
        mimeType: generated.mimeType, bytes: generated.buffer.byteLength,
        ...(dims ?? {}),
        ...('videoParams' in generated ? { videoParams: generated.videoParams } : {}),
      };
    },
    resolveOwnedMedia,
    getImageConfig,
    getVideoConfig,
    imageCapabilities,
    videoCapabilities,
    saveGhostMedia,
    sniffDepositMime,
    depositMedia,
    depositUsageBytes,
    releaseDeposit,
    searchWeb,
    claimPipeCall,
    settlePipeCallClaim,
    ...overrides,
  } as CindySlotDeps);
  return {
    slot,
    generateImage,
    editImage,
    generateVideo,
    editVideo,
    resolveOwnedMedia,
    getImageConfig,
    getVideoConfig,
    videoCapabilities,
    saveGhostMedia,
    sniffDepositMime,
    depositMedia,
    depositUsageBytes,
    releaseDeposit,
    searchWeb,
    claimPipeCall,
    settlePipeCallClaim,
  };
}

const REQ = { type: 'cindy-request', kind: 'gen_image', prompt: '一只猫' };
const HASH_S = '5'.repeat(64);
const EDIT_REQ = { type: 'cindy-request', kind: 'edit_image', prompt: '加顶帽子', hashes: [HASH_S] };

describe('Core 媒体兼容入口', () => {
  it('改图把归属校验得到的受管引用交给 Core，保留视频适配器所需的路径', async () => {
    const url = `cindy-media://blobs/${HASH_S}.png`;
    const output = { url, hash: HASH_S, ext: '.png', mimeType: 'image/png', bytes: 1 };
    const invokeMedia = vi.fn(async () => output);
    const { slot } = makeSlot({
      invokeMedia,
      resolveOwnedMedia: vi.fn(async () => ({ absPath: '/disk/source.png', url })),
    });
    expect(await slot.handleModelRequest('art', {
      kind: 'edit_image', prompt: '换成蓝色', hashes: [HASH_S],
    })).toMatchObject({ ok: true });
    expect(invokeMedia).toHaveBeenCalledWith(expect.objectContaining({
      imagePaths: ['/disk/source.png'], imageRefs: [url],
    }));
  });

  it('保留 Core 已入仓的结果，不要求再次生成图片字节', async () => {
    const media = {
      url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
      hash: 'a'.repeat(64), ext: '.png', mimeType: 'image/png',
      bytes: 1024, width: 512, height: 512,
    };
    const invokeMedia = vi.fn(async () => media);
    const saveGhostMedia = vi.fn(async () => media);
    const { slot, generateImage } = makeSlot({
      invokeMedia, saveGhostMedia,
    } as unknown as Partial<CindySlotDeps>);

    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({
      ok: true, url: media.url, hash: media.hash, width: 512, height: 512,
    });
    expect(invokeMedia).toHaveBeenCalledOnce();
    expect(generateImage).not.toHaveBeenCalled();
    expect(saveGhostMedia).toHaveBeenCalledWith(expect.objectContaining({ media }));
  });
});

describe('载荷校验', () => {
  it('未知 kind / 空 prompt / 超长 prompt → 结构化拒绝', async () => {
    const { slot } = makeSlot();
    expect(await slot.handleModelRequest('art', { kind: 'gen_audio', prompt: 'x' })).toMatchObject({ ok: false });
    expect(await slot.handleModelRequest('art', { kind: 'gen_image', prompt: '  ' })).toMatchObject({ ok: false });
    expect(
      await slot.handleModelRequest('art', { kind: 'gen_image', prompt: 'x'.repeat(4001) }),
    ).toMatchObject({ ok: false });
  });

  it('Art keeps an explicit subscription image model for generation and editing with the unified label', async () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setOpenAiImagesApiKeyConfigured(false);
    const config = deriveCindyMediaConfig(getActiveCatalog().providers, 'image');
    const id = 'openai/gpt-image-2';
    expect(config.models.find(m => m.id === id)).toMatchObject({ label: 'GPT Image Gen', supportsEdit: true });
    const { slot, generateImage, editImage } = makeSlot({
      getImageConfig: () => config,
    });
    for (const request of [{ ...REQ, model: id }, { ...EDIT_REQ, model: id }]) {
      expect(await slot.handleModelRequest('art', request)).toMatchObject({
        ok: true, model: id, modelLabel: 'GPT Image Gen',
      });
    }
    expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({ model: id }));
    expect(editImage).toHaveBeenCalledWith(expect.objectContaining({ model: id }));
  });

  it('旧插件模型名:名单内透传,唯一 basename 升级,失效值回落当前默认', async () => {
    const { slot, generateImage } = makeSlot();
    const ok = await slot.handleModelRequest('art', { ...REQ, model: 'gemini-3-pro-image' });
    expect(ok).toMatchObject({ ok: true });
    expect(generateImage).toHaveBeenLastCalledWith({
      prompt: '一只猫',
      model: 'gemini-3-pro-image',
    });

    const namespaced = makeSlot({
      getImageConfig: vi.fn(() => ({
        models: [
          {
            id: 'openai/gpt-image-2',
            label: 'GPT Image 2',
            supportsEdit: true,
          },
        ],
        defaults: {
          standard: 'openai/gpt-image-2',
          draft: 'openai/gpt-image-2',
          best: 'openai/gpt-image-2',
        },
      })) as unknown as CindySlotDeps['getImageConfig'],
    });
    expect(await namespaced.slot.handleModelRequest('art', { ...REQ, model: 'gpt-image-2' })).toMatchObject({
      ok: true,
      model: 'openai/gpt-image-2',
    });
    expect(namespaced.generateImage).toHaveBeenCalledWith({
      prompt: '一只猫',
      model: 'openai/gpt-image-2',
    });

    const fallback = await slot.handleModelRequest('art', { ...REQ, model: 'dall-e-9' });
    expect(fallback).toMatchObject({ ok: true, model: 'gpt-image-2' });
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });
  });

  it('缺省模型 = gpt-image-2', async () => {
    const { slot, generateImage } = makeSlot();
    await slot.handleModelRequest('art', REQ);
    expect(generateImage).toHaveBeenCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });
  });

  it('档位双轨:tier 经主机表翻译;显式 model 优先于 tier;未知档位拒', async () => {
    const { slot, generateImage } = makeSlot();
    await slot.handleModelRequest('art', { ...REQ, tier: 'draft' });
    expect(generateImage).toHaveBeenLastCalledWith({
      prompt: '一只猫',
      model: 'gemini-3.1-flash-image',
    });
    await slot.handleModelRequest('art', { ...REQ, tier: 'best' });
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });

    // 用户显式点名压过意识的档位意图。
    await slot.handleModelRequest('art', { ...REQ, tier: 'draft', model: 'gpt-image-2' });
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });

    const bad = await slot.handleModelRequest('art', { ...REQ, tier: 'ultra' });
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { message: string }).message).toContain('档位');
  });

  it('画幅意图:合法比例透传;不传时载荷无 aspectRatio 键;未知比例拒', async () => {
    const { slot, generateImage } = makeSlot();
    const ok = await slot.handleModelRequest('art', { ...REQ, aspectRatio: '3:2' });
    expect(ok).toMatchObject({ ok: true });
    expect(generateImage).toHaveBeenLastCalledWith({
      prompt: '一只猫',
      model: 'gpt-image-2',
      aspectRatio: '3:2',
    });

    // 不传 = 与老协议同形(连键都没有),后端走缺省 auto。
    await slot.handleModelRequest('art', REQ);
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });

    const bad = await slot.handleModelRequest('art', { ...REQ, aspectRatio: '21:9' });
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { message: string }).message).toContain('画幅');
    expect(generateImage).toHaveBeenCalledTimes(2);
  });

  it('画幅意图图像类通吃:改图也收 aspectRatio;不传时载荷无该键', async () => {
    const { slot, editImage } = makeSlot();
    const ok = await slot.handleModelRequest('art', { ...EDIT_REQ, aspectRatio: '1:1' });
    expect(ok).toMatchObject({ ok: true });
    expect(editImage).toHaveBeenLastCalledWith({
      prompt: '加顶帽子',
      model: 'gpt-image-2',
      imagePaths: [`/disk/${HASH_S}.png`],
      aspectRatio: '1:1',
    });

    // 不传 = 与老协议同形(连键都没有),后端 auto = 跟随源图画幅。
    await slot.handleModelRequest('art', EDIT_REQ);
    expect(editImage).toHaveBeenLastCalledWith({
      prompt: '加顶帽子',
      model: 'gpt-image-2',
      imagePaths: [`/disk/${HASH_S}.png`],
    });
  });

  it('aspectRatio 不收视频:视频带图像画幅 → 明拒且不触发生成', async () => {
    const { slot, generateVideo } = makeSlot();
    const videoBad = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_video',
      prompt: '一只猫奔跑',
      aspectRatio: '2:3',
    });
    expect(videoBad).toMatchObject({ ok: false });
    expect((videoBad as { message: string }).message).toContain('ratio');
    expect(generateVideo).not.toHaveBeenCalled();
  });
});

describe('Cindy Web Search', () => {
  const SEARCH_REQ = {
    type: 'cindy-request',
    kind: 'search_web',
    query: '  Cindy Web Search  ',
    provider: 'cindy',
    callId: 'call-search-1',
    callerTool: 'research',
  };

  const searchGhost = () => fakeGhost({ model: { search: ['web'] } });

  it('按能力声明放行，trim query、补默认结果数并保持逻辑 Provider 为 cindy', async () => {
    const searchWeb = vi.fn(async () => ({
      ok: true as const,
      results: [
        {
          title: 'Result',
          url: 'https://example.test/result',
          snippet: 'Summary',
        },
      ],
      requestId: 'litellm-call-1',
    }));
    const { slot, claimPipeCall, settlePipeCallClaim } = makeSlot({
      getGhost: searchGhost,
      searchWeb,
    });

    const result = await slot.handleModelRequest('art', SEARCH_REQ);

    expect(searchWeb).toHaveBeenCalledWith({ query: 'Cindy Web Search', limit: 5 });
    expect(claimPipeCall).toHaveBeenCalledWith(
      'art',
      'call-search-1',
      'research',
      'cindy.search.web',
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
    expect(settlePipeCallClaim).toHaveBeenCalledWith(
      'art',
      'call-search-1',
      'research',
      'cindy.search.web',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      false,
    );
    expect(result).toEqual({
      ok: true,
      provider: 'cindy',
      results: [
        {
          title: 'Result',
          url: 'https://example.test/result',
          snippet: 'Summary',
        },
      ],
    });
  });

  it('权限不足返回 PERMISSION_DENIED；非法参数返回 INVALID_PARAMS，且不出网', async () => {
    const searchWeb = vi.fn();
    for (const getGhost of [
      () => fakeGhost({ enabled: false, model: { search: ['web'] } }),
      () => fakeGhost({ cindy: false, model: { search: ['web'] } }),
      () => fakeGhost(),
    ]) {
      const denied = makeSlot({ getGhost, searchWeb });
      expect(await denied.slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({
        ok: false,
        errorCode: 'PERMISSION_DENIED',
      });
    }

    const unbound = makeSlot({
      getGhost: searchGhost,
      searchWeb,
      claimPipeCall: vi.fn(() => false),
    });
    expect(await unbound.slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });

    const { slot } = makeSlot({ getGhost: searchGhost, searchWeb });
    for (const request of [
      { ...SEARCH_REQ, provider: 'tavily' },
      { ...SEARCH_REQ, query: '   ' },
      { ...SEARCH_REQ, query: 'x'.repeat(2001) },
      { ...SEARCH_REQ, limit: 0 },
      { ...SEARCH_REQ, limit: 1.5 },
      { ...SEARCH_REQ, limit: 11 },
      { ...SEARCH_REQ, callId: '' },
      { ...SEARCH_REQ, callerTool: '' },
    ]) {
      expect(await slot.handleModelRequest('art', request)).toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });
    }
    expect(searchWeb).not.toHaveBeenCalled();
  });

  it('能力未接线、并发受限和账号切换等前置失败不消费 binding', async () => {
    const notConfigured = makeSlot({
      getGhost: searchGhost,
      searchWeb: undefined,
    });
    expect(await notConfigured.slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({
      ok: false,
      errorCode: 'NOT_CONFIGURED',
    });
    expect(notConfigured.claimPipeCall).not.toHaveBeenCalled();
    expect(notConfigured.settlePipeCallClaim).not.toHaveBeenCalled();

    const rateLimited = makeSlot({
      getGhost: searchGhost,
      getInflightLimit: () => 0,
    });
    expect(await rateLimited.slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({
      ok: false,
      errorCode: 'RATE_LIMITED',
    });
    expect(rateLimited.claimPipeCall).not.toHaveBeenCalled();
    expect(rateLimited.settlePipeCallClaim).not.toHaveBeenCalled();

    const switching = makeSlot({
      getGhost: searchGhost,
      isOwnerBoundaryPending: () => true,
    });
    expect(await switching.slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({
      ok: false,
      errorCode: 'UPSTREAM_UNAVAILABLE',
    });
    expect(switching.claimPipeCall).not.toHaveBeenCalled();
    expect(switching.settlePipeCallClaim).not.toHaveBeenCalled();
  });

  // #7730 review:首次登录凭证还在下发或同步暂时失败时,搜索服务因缺 key 回
  // NOT_CONFIGURED。这是马上会好的临时状态,按账号切换同一口径回 UPSTREAM_UNAVAILABLE,
  // 且未出网,binding 仍可重试。已就绪时的 NOT_CONFIGURED(服务端未配置)原样透传。
  it.each([
    [false, true, 'UPSTREAM_UNAVAILABLE'],
    [false, false, 'NOT_CONFIGURED'],
    [true, true, 'NOT_CONFIGURED'],
  ] as const)('搜索未就绪 NOT_CONFIGURED、模型服务就绪=%s、凭证暂时不可用=%s → %s', async (ready, transient, errorCode) => {
    const { slot, settlePipeCallClaim } = makeSlot({
      getGhost: searchGhost,
      searchWeb: vi.fn(async () => ({
        ok: false as const,
        errorCode: 'NOT_CONFIGURED' as const,
        message: '搜索尚未就绪',
        requestStarted: false,
      })),
      isModelAccessReady: () => ready,
      isModelAccessTransientlyUnavailable: () => transient,
    });
    expect(await slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({ ok: false, errorCode });
    expect(settlePipeCallClaim).toHaveBeenLastCalledWith(
      'art',
      'call-search-1',
      'research',
      'cindy.search.web',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      true,
    );
  });

  // #7730 review:凭证在 await 期间写入时,事后探测已是就绪;调用开始时的临时状态
  // 仍然算数,否则一次马上能成的请求会被报成终态。
  it('搜索出网前凭证暂时不可用、返回前凭证已写入 → 仍按临时状态回 UPSTREAM_UNAVAILABLE', async () => {
    let provisioning = true;
    const { slot } = makeSlot({
      getGhost: searchGhost,
      searchWeb: vi.fn(async () => {
        provisioning = false;
        return {
          ok: false as const,
          errorCode: 'NOT_CONFIGURED' as const,
          message: '搜索尚未就绪',
          requestStarted: false,
        };
      }),
      isModelAccessReady: () => !provisioning,
      isModelAccessTransientlyUnavailable: () => provisioning,
    });
    expect(await slot.handleModelRequest('art', SEARCH_REQ)).toMatchObject({
      ok: false,
      errorCode: 'UPSTREAM_UNAVAILABLE',
    });
  });

  it('仅明确未出网的失败允许重试；已出网错误保留错误码并消费 binding', async () => {
    const notStartedSearch = vi.fn(async () => ({
      ok: false as const,
      errorCode: 'NOT_CONFIGURED' as const,
      message: '搜索尚未配置',
      requestStarted: false,
    }));
    const notStarted = makeSlot({ getGhost: searchGhost, searchWeb: notStartedSearch });
    expect(await notStarted.slot.handleModelRequest('art', SEARCH_REQ)).toEqual({
      ok: false,
      errorCode: 'NOT_CONFIGURED',
      message: '搜索尚未配置',
    });
    expect(notStarted.settlePipeCallClaim).toHaveBeenCalledWith(
      'art',
      'call-search-1',
      'research',
      'cindy.search.web',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      true,
    );

    const searchWeb = vi.fn(async () => ({
      ok: false as const,
      errorCode: 'QUOTA_EXHAUSTED' as const,
      message: 'Cindy AI 搜索额度不足',
      requestStarted: true,
      status: 402,
      requestId: 'litellm-call-2',
    }));
    const quota = makeSlot({ getGhost: searchGhost, searchWeb });
    expect(await quota.slot.handleModelRequest('art', SEARCH_REQ)).toEqual({
      ok: false,
      errorCode: 'QUOTA_EXHAUSTED',
      message: 'Cindy AI 搜索额度不足',
    });

    expect(quota.claimPipeCall).toHaveBeenCalledTimes(1);
    expect(quota.settlePipeCallClaim).toHaveBeenCalledWith(
      'art',
      'call-search-1',
      'research',
      'cindy.search.web',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      false,
    );
    expect(searchWeb).toHaveBeenCalledTimes(1);
  });
});

describe('视频画面参数', () => {
  const VIDEO_REQ = { type: 'cindy-request', kind: 'gen_video', prompt: '一只猫奔跑' };
  const EDIT_VIDEO_REQ = {
    type: 'cindy-request',
    kind: 'edit_video',
    prompt: '让它动起来',
    hashes: [HASH_S],
  };

  it('合法参数透传;不传时载荷与老协议同形;实际生效参数随结果回传', async () => {
    const { slot, generateVideo } = makeSlot();
    const ok = await slot.handleModelRequest('art', {
      ...VIDEO_REQ,
      ratio: '9:16',
      resolution: '1080p',
      duration: 8,
      fps: 24,
    });
    expect(ok).toMatchObject({ ok: true });
    expect(generateVideo).toHaveBeenLastCalledWith({
      prompt: '一只猫奔跑',
      model: 'seedance-fast',
      ratio: '9:16',
      resolution: '1080p',
      duration: 8,
      fps: 24,
    });

    // 一项都不传 = 老协议逐字节同形(连键都没有),后端走型号出厂默认。
    const bare = await slot.handleModelRequest('art', VIDEO_REQ);
    expect(generateVideo).toHaveBeenLastCalledWith({ prompt: '一只猫奔跑', model: 'seedance-fast' });
    // 回执照样带回来(注入实现给了就透传),意识据此判断参数是否兑现。
    expect(bare).toMatchObject({
      ok: true,
      videoParams: { durationSeconds: 4, resolution: '720p', ratio: '16:9', fps: 24 },
    });
  });

  it('音频开关三态:不传时载荷里连键都没有,true/false 各自原样透传', async () => {
    const { slot, generateVideo } = makeSlot();

    // 不传 = 存量行为:载荷里没有 audio 键,链上一路不向上游提音频。
    // 这条是本字段的兼容底线——挂了就意味着存量插件的产出被改了。
    await slot.handleModelRequest('art', VIDEO_REQ);
    expect(generateVideo).toHaveBeenLastCalledWith({ prompt: '一只猫奔跑', model: 'seedance-fast' });

    for (const audio of [true, false]) {
      const ok = await slot.handleModelRequest('art', { ...VIDEO_REQ, audio });
      expect(ok, `audio=${audio}`).toMatchObject({ ok: true });
      expect(generateVideo).toHaveBeenLastCalledWith({
        prompt: '一只猫奔跑',
        model: 'seedance-fast',
        audio,
      });
    }
  });

  it('音频开关只收 boolean:近似真值一律拒且不触发生成', async () => {
    const { slot, generateVideo } = makeSlot();
    for (const bad of ['true', 'false', 1, 0, null, {}]) {
      const r = await slot.handleModelRequest('art', { ...VIDEO_REQ, audio: bad });
      expect(r, JSON.stringify(bad)).toMatchObject({ ok: false });
      expect((r as { message: string }).message).toContain('audio');
    }
    expect(generateVideo).not.toHaveBeenCalled();
  });

  it('音频开关是视频专用:图像类代办带 audio → 明拒且不触发生成', async () => {
    const { slot, generateImage } = makeSlot();
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_image',
      prompt: '一只猫',
      audio: true,
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('audio');
    expect(generateImage).not.toHaveBeenCalled();
  });

  it('型号没有音频开关:显式传即明拒;不传照旧放行', async () => {
    // happyhorse 的真实形态:接入的三个变体都没有音频旋钮。
    const videoCapabilities = vi.fn(() => ({
      durations: [5],
      resolutions: ['720p', '1080p'],
      ratios: ['16:9'],
      fps: [24],
      maxImagesByRefMode: { first_and_last_frame: 1, reference_image: 9 },
      supportsAudio: false,
    }));
    const { slot, generateVideo } = makeSlot({ videoCapabilities } as Partial<CindySlotDeps>);

    const denied = await slot.handleModelRequest('art', { ...VIDEO_REQ, audio: true });
    expect(denied).toMatchObject({ ok: false });
    // 拒绝话术要给出路(不传即按型号默认),不是光说一句不支持。
    expect((denied as { message: string }).message).toContain('不传');
    expect(generateVideo).not.toHaveBeenCalled();

    // 不传的单子不受影响:没有音频能力的型号照样能出片。
    const ok = await slot.handleModelRequest('art', VIDEO_REQ);
    expect(ok).toMatchObject({ ok: true });
    expect(generateVideo).toHaveBeenLastCalledWith({ prompt: '一只猫奔跑', model: 'seedance-fast' });
  });

  it('supportsAudio 缺席(老注入实现):跳过按型号校验,不误拒', async () => {
    const videoCapabilities = vi.fn(() => ({
      durations: [4],
      resolutions: ['720p'],
      ratios: ['16:9'],
      fps: [24],
    }));
    const { slot, generateVideo } = makeSlot({ videoCapabilities } as Partial<CindySlotDeps>);
    const ok = await slot.handleModelRequest('art', { ...VIDEO_REQ, audio: true });
    expect(ok).toMatchObject({ ok: true });
    expect(generateVideo).toHaveBeenLastCalledWith({
      prompt: '一只猫奔跑',
      model: 'seedance-fast',
      audio: true,
    });
  });

  it('音轨回执随结果带回(注入实现给了就透传)', async () => {
    const generateVideo = vi.fn(async () => ({
      buffer: new Uint8Array([7, 8, 9]),
      mimeType: 'video/mp4',
      videoParams: { durationSeconds: 4, resolution: '720p', ratio: '16:9', fps: 24, audio: true },
    }));
    const { slot } = makeSlot({ generateVideo } as Partial<CindySlotDeps>);
    const ok = await slot.handleModelRequest('art', { ...VIDEO_REQ, audio: true });
    expect(ok).toMatchObject({ ok: true, videoParams: { audio: true } });
  });

  it('部分传参:只展开传了的键,其余不出现在载荷里', async () => {
    const { slot, editVideo } = makeSlot();
    const ok = await slot.handleModelRequest('art', { ...EDIT_VIDEO_REQ, resolution: '480p' });
    expect(ok).toMatchObject({ ok: true });
    expect(editVideo).toHaveBeenLastCalledWith({
      prompt: '让它动起来',
      model: 'seedance-fast',
      imagePaths: [`/disk/${HASH_S}.png`],
      // refMode 有缺省值(不是"传了才出现"的可选键),始终随载荷下发
      refMode: 'first_and_last_frame',
      resolution: '480p',
    });
  });

  it('值域粗筛:未知比例/分辨率、非正整数时长与帧率一律拒且不触发生成', async () => {
    const { slot, generateVideo } = makeSlot();
    for (const bad of [
      { ratio: '21:9' },
      { resolution: '4k' },
      { duration: 0 },
      { duration: 4.5 },
      { duration: -1 },
      { duration: 999 },
      { duration: '8' },
      { fps: 0 },
      { fps: 1000 },
    ]) {
      const r = await slot.handleModelRequest('art', { ...VIDEO_REQ, ...bad });
      expect(r, JSON.stringify(bad)).toMatchObject({ ok: false });
    }
    expect(generateVideo).not.toHaveBeenCalled();
  });

  it('按型号二次校验:型号不支持的时长明拒,话术带该型号可用值', async () => {
    const { slot, generateVideo } = makeSlot();
    // 5 秒在协议层粗筛内,但仿 seedance 的支持集是 4/6/8/10。
    const bad = await slot.handleModelRequest('art', { ...VIDEO_REQ, duration: 5 });
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { message: string }).message).toContain('4 / 6 / 8 / 10');
    expect(generateVideo).not.toHaveBeenCalled();
  });

  it('videoCapabilities 缺席(查无该型号)→ 跳过按型号校验,粗筛过了就放行', async () => {
    const { slot, generateVideo } = makeSlot({
      videoCapabilities: vi.fn(() => null) as unknown as CindySlotDeps['videoCapabilities'],
    });
    const ok = await slot.handleModelRequest('art', { ...VIDEO_REQ, duration: 5 });
    expect(ok).toMatchObject({ ok: true });
    expect(generateVideo).toHaveBeenLastCalledWith({
      prompt: '一只猫奔跑',
      model: 'seedance-fast',
      duration: 5,
    });
  });

  it('画面参数不收图像类:生图/改图带 resolution → 明拒且不触发生成', async () => {
    const { slot, generateImage, editImage } = makeSlot();
    const genBad = await slot.handleModelRequest('art', { ...REQ, resolution: '1080p' });
    expect(genBad).toMatchObject({ ok: false });
    expect((genBad as { message: string }).message).toContain('aspectRatio');
    expect(generateImage).not.toHaveBeenCalled();

    const editBad = await slot.handleModelRequest('art', { ...EDIT_REQ, duration: 4 });
    expect(editBad).toMatchObject({ ok: false });
    expect(editImage).not.toHaveBeenCalled();
  });
});

describe('目录空清单 = 能力暂不可用', () => {
  const EMPTY_CONFIG = { models: [], defaults: null };

  it('视频清单空 → gen_video 拒单且不触发生成;同意识的图像代办不受影响', async () => {
    const { slot, generateVideo, generateImage } = makeSlot({
      getVideoConfig: vi.fn(() => EMPTY_CONFIG) as unknown as CindySlotDeps['getVideoConfig'],
    });
    const bad = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_video',
      prompt: '一只猫奔跑',
    });
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { message: string }).message).toContain('视频');
    expect(generateVideo).not.toHaveBeenCalled();

    // 图像清单还在 → 照常干活(降级只影响空的那个类目)。
    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({ ok: true });
    expect(generateImage).toHaveBeenCalledTimes(1);
  });

  it('图像清单空 → gen_image / edit_image 都拒单,显式点名与档位也不能绕过', async () => {
    const { slot, generateImage, editImage } = makeSlot({
      getImageConfig: vi.fn(() => EMPTY_CONFIG) as unknown as CindySlotDeps['getImageConfig'],
    });
    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({ ok: false });
    expect(await slot.handleModelRequest('art', { ...REQ, model: 'gpt-image-2' })).toMatchObject({
      ok: false,
    });
    expect(await slot.handleModelRequest('art', { ...REQ, tier: 'best' })).toMatchObject({
      ok: false,
    });
    expect(await slot.handleModelRequest('art', EDIT_REQ)).toMatchObject({ ok: false });
    expect(generateImage).not.toHaveBeenCalled();
    expect(editImage).not.toHaveBeenCalled();
  });

  // #7581:模型服务不再是插件级前置门禁,未登录时媒体代办要在调用这一刻给出对因的错误,
  // 而不是"目录暂时取不到、重启试试"。已登录但目录为空仍是旧口径的临时状态。
  // 账号切换期间网关能力暂时为否:仍按临时状态回复,不能误判为未登录。
  // 首次登录凭证还在下发(key 未写入)或同步暂时失败(同账号可重试)同理。
  it.each([
    [false, false, false, 'NO_CANDIDATE', 'Cindy 模型服务未登录'],
    [true, false, false, undefined, '模型目录暂时取不到'],
    [false, true, false, undefined, '模型目录暂时取不到'],
    [false, false, true, undefined, '模型目录暂时取不到'],
  ] as const)('图像清单空、模型服务就绪=%s、账号切换中=%s、凭证暂时不可用=%s → 对因的拒单', async (ready, switching, provisioning, errorCode, text) => {
    const { slot, generateImage } = makeSlot({
      getImageConfig: vi.fn(() => EMPTY_CONFIG) as unknown as CindySlotDeps['getImageConfig'],
      isModelAccessReady: () => ready,
      isModelAccessTransientlyUnavailable: () => provisioning,
      isOwnerBoundaryPending: () => switching,
    });
    const result = (await slot.handleModelRequest('art', REQ)) as {
      ok: boolean;
      message: string;
      errorCode?: string;
    };
    expect(result).toMatchObject({ ok: false });
    expect(result.errorCode).toBe(errorCode);
    expect(result.message).toContain(text);
    expect(generateImage).not.toHaveBeenCalled();
  });
});

describe('媒体选型没有逐插件覆盖(2026-10 起只走系统默认)', () => {
  it('默认 → 档位 → 调用显式点名;不再向宿主查询插件覆盖', async () => {
    const { slot, generateImage, editImage, generateVideo } = makeSlot();
    await slot.handleModelRequest('art', REQ);
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });
    await slot.handleModelRequest('art', { ...REQ, tier: 'draft' });
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gemini-3.1-flash-image' });
    await slot.handleModelRequest('art', { ...REQ, tier: 'draft', model: 'gemini-3-pro-image' });
    expect(generateImage).toHaveBeenLastCalledWith({ prompt: '一只猫', model: 'gemini-3-pro-image' });
    await slot.handleModelRequest('art', EDIT_REQ);
    expect(editImage).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt-image-2' }));
    await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'gen_video', prompt: '一只猫奔跑' });
    expect(generateVideo).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'seedance-fast' }));
  });
});

describe('视频代办(gen_video / edit_video)', () => {
  const VREQ = { type: 'cindy-request', kind: 'gen_video', prompt: '一只猫奔跑' };

  it('gen_video happy path:走视频白名单默认款,产物同一条落仓链路', async () => {
    const { slot, generateVideo, getVideoConfig, saveGhostMedia } = makeSlot();
    const r = await slot.handleModelRequest('art', VREQ);
    expect(r).toMatchObject({ ok: true, model: 'seedance-fast', modelLabel: 'Seedance 快速' });
    expect(getVideoConfig).toHaveBeenCalledWith('generate');
    expect(generateVideo).toHaveBeenCalledWith({ prompt: '一只猫奔跑', model: 'seedance-fast' });
    expect(saveGhostMedia).toHaveBeenCalledWith(expect.objectContaining({
      media: expect.objectContaining({ mimeType: 'video/mp4' }),
    }));
  });

  it('tier 档位查视频翻译表(best → seedance-pro);失效点名回落默认', async () => {
    const { slot, generateVideo } = makeSlot();
    await slot.handleModelRequest('art', { ...VREQ, tier: 'best' });
    expect(generateVideo).toHaveBeenLastCalledWith({ prompt: '一只猫奔跑', model: 'seedance-pro' });
    const fallback = await slot.handleModelRequest('art', { ...VREQ, model: 'gpt-image-2' });
    expect(fallback).toMatchObject({ ok: true, model: 'seedance-fast' });
    expect(generateVideo).toHaveBeenLastCalledWith({
      prompt: '一只猫奔跑',
      model: 'seedance-fast',
    });
  });

  it('edit_video:参考图归属校验后按路径注入;上限 2 张,超限拒', async () => {
    const { slot, editVideo, getVideoConfig, resolveOwnedMedia } = makeSlot();
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: '让它动起来',
      hashes: [HASH_S],
    });
    expect(r).toMatchObject({ ok: true });
    expect(getVideoConfig).toHaveBeenCalledWith('edit');
    expect(resolveOwnedMedia).toHaveBeenCalledWith('art', HASH_S, 'cloud:test-owner:1');
    expect(editVideo).toHaveBeenCalledWith({
      prompt: '让它动起来',
      model: 'seedance-fast',
      imagePaths: [`/disk/${HASH_S}.png`],
      // 不传 refMode 的老调用方落首尾帧
      refMode: 'first_and_last_frame',
    });
    const over = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: 'x',
      hashes: Array(3).fill(HASH_S),
    });
    expect(over).toMatchObject({ ok: false });
    expect((over as { message: string }).message).toContain('上限 2');
  });

  it('refMode:reference_image → 上限放宽到 9 张并原样透传', async () => {
    const { slot, editVideo } = makeSlot();
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: '[Image 1] 的人穿着 [Image 2] 的衣服',
      refMode: 'reference_image',
      hashes: Array(3).fill(HASH_S),
    });
    expect(r).toMatchObject({ ok: true });
    expect(editVideo).toHaveBeenLastCalledWith({
      prompt: '[Image 1] 的人穿着 [Image 2] 的衣服',
      model: 'seedance-fast',
      imagePaths: Array(3).fill(`/disk/${HASH_S}.png`),
      refMode: 'reference_image',
    });
  });

  it('refMode:reference_image 超过 9 张 → 协议层粗筛拒', async () => {
    const { slot, editVideo } = makeSlot();
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: 'x',
      refMode: 'reference_image',
      hashes: Array(10).fill(HASH_S),
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('上限 9');
    expect(editVideo).not.toHaveBeenCalled();
  });

  it('型号不支持该 refMode → 明拒,不降级成另一种用法', async () => {
    const { slot, editVideo } = makeSlot({
      videoCapabilities: vi.fn(() => ({
        durations: [5],
        resolutions: ['720p'],
        ratios: ['16:9'],
        fps: [24],
        // 只有首尾帧用法
        maxImagesByRefMode: { first_and_last_frame: 1 },
      })) as unknown as CindySlotDeps['videoCapabilities'],
    });
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: 'x',
      refMode: 'reference_image',
      hashes: [HASH_S],
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('不支持参考图用法');
    expect(editVideo).not.toHaveBeenCalled();
  });

  it('型号张数上限低于协议层粗筛 → 按型号拒并报该型号的上限', async () => {
    const { slot, editVideo } = makeSlot({
      videoCapabilities: vi.fn(() => ({
        durations: [5],
        resolutions: ['720p'],
        ratios: ['16:9'],
        fps: [24],
        maxImagesByRefMode: { first_and_last_frame: 1, reference_image: 9 },
      })) as unknown as CindySlotDeps['videoCapabilities'],
    });
    // 协议层首尾帧上限是 2,这个型号只吃 1 张(happyhorse i2v 的情形)
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: 'x',
      hashes: [HASH_S, HASH_S],
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('最多 1 张参考图');
    expect(editVideo).not.toHaveBeenCalled();
  });

  it('refMode 值域粗筛 + 只认 edit_video(带错代办类型明拒)', async () => {
    const { slot } = makeSlot();
    const bogus = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_video',
      prompt: 'x',
      refMode: 'last_frame_only',
      hashes: [HASH_S],
    });
    expect(bogus).toMatchObject({ ok: false });
    expect((bogus as { message: string }).message).toContain('未知参考图用法');

    const wrongKind = await slot.handleModelRequest('art', {
      ...VREQ,
      refMode: 'reference_image',
    });
    expect(wrongKind).toMatchObject({ ok: false });
    expect((wrongKind as { message: string }).message).toContain('仅支持 edit_video');
  });

  it('详单只有 image → 视频代办拒且提示补声明(类目粒度资格审)', async () => {
    const { slot, generateVideo } = makeSlot({
      getGhost: () => fakeGhost({ model: { image: ['generate', 'edit'] } }),
    });
    const r = await slot.handleModelRequest('art', VREQ);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('cindy.video');
    expect(generateVideo).not.toHaveBeenCalled();
  });
});

describe('能力粒度资格审(model 详单)', () => {
  it('详单只有 generate → 出图放行,改图拒', async () => {
    const { slot, editImage } = makeSlot({ getGhost: () => fakeGhost({ model: { image: ['generate'] } }) });
    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({ ok: true });
    const r = await slot.handleModelRequest('art', EDIT_REQ);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('edit');
    expect(editImage).not.toHaveBeenCalled();
  });

  it('老包缺详单 = 零能力,一切代办拒且明确未声明 cindy 能力', async () => {
    const { slot, generateImage } = makeSlot({ getGhost: () => fakeGhost({ model: null }) });
    const r = await slot.handleModelRequest('art', REQ);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('未声明 cindy 能力');
    expect(generateImage).not.toHaveBeenCalled();
  });
});

describe('资格审', () => {
  it('未装入 / 沉睡 → 拒', async () => {
    const gone = makeSlot({ getGhost: () => null });
    expect(await gone.slot.handleModelRequest('art', REQ)).toMatchObject({ ok: false });
    const asleep = makeSlot({ getGhost: () => fakeGhost({ enabled: false }) });
    expect(await asleep.slot.handleModelRequest('art', REQ)).toMatchObject({ ok: false });
  });

  it('身份卡未声明 cindy 能力 → 结构上无此器官,拒', async () => {
    const { slot, generateImage } = makeSlot({ getGhost: () => fakeGhost({ cindy: false }) });
    const r = await slot.handleModelRequest('art', REQ);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('cindy');
    expect(generateImage).not.toHaveBeenCalled();
  });
});

describe('代办链路', () => {
  it('happy path:生成 → 落仓记账 → 只回字符串(指纹/地址)', async () => {
    const { slot, generateImage, saveGhostMedia } = makeSlot();
    const r = await slot.handleModelRequest('art', REQ);
    expect(r).toEqual({
      ok: true,
      url: 'cindy-media://blobs/abc.png',
      hash: 'a'.repeat(64),
      ext: '.png',
      // 实际选型随结果回传(主机权威信息,意识 note/用户可见)。
      model: 'gpt-image-2',
      modelLabel: 'GPT Image 2',
    });
    expect(generateImage).toHaveBeenCalledWith({ prompt: '一只猫', model: 'gpt-image-2' });
    expect(saveGhostMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        ghostId: 'art',
        media: expect.objectContaining({ mimeType: 'image/png' }),
        ownerScopeKey: 'cloud:test-owner:1',
      }),
    );
  });

  it('生成期间切换账号时不保存旧作用域产物', async () => {
    let ownerScopeKey = 'cloud:owner-a:1';
    const saveGhostMedia = vi.fn();
    const { slot } = makeSlot({
      getOwnerScopeKey: () => ownerScopeKey,
      generateImage: vi.fn(async () => {
        ownerScopeKey = 'cloud:owner-b:2';
        return { buffer: new Uint8Array([1, 2, 3]), mimeType: 'image/png' };
      }),
      saveGhostMedia,
    });

    const result = await slot.handleModelRequest('art', REQ);

    expect(result).toMatchObject({ ok: false });
    expect((result as { message: string }).message).toContain('账号已切换');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('生成期间 Ghost durable owner 变为 mismatch 时不保存产物', async () => {
    // 模拟另一实例改写全局 durable Ghost projection owner:进程内 boundaryDepth
    // 与 owner scope key 都不变,但 Ghost 专属边界(isOwnerBoundaryPending 已含
    // durable owner 检查)在任务执行中变 pending,在途任务必须收口。
    let boundaryPending = false;
    const saveGhostMedia = vi.fn();
    const { slot } = makeSlot({
      isOwnerBoundaryPending: () => boundaryPending,
      generateImage: vi.fn(async () => {
        boundaryPending = true;
        return { buffer: new Uint8Array([1, 2, 3]), mimeType: 'image/png' };
      }),
      saveGhostMedia,
    });

    const result = await slot.handleModelRequest('art', REQ);

    expect(result).toMatchObject({ ok: false });
    expect((result as { message: string }).message).toContain('账号已切换');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('保存期间切换账号时不向新作用域返回旧产物', async () => {
    let ownerScopeKey = 'cloud:owner-a:1';
    const saveGhostMedia = vi.fn(async (params: { ownerScopeKey: string }) => {
      expect(params.ownerScopeKey).toBe('cloud:owner-a:1');
      ownerScopeKey = 'cloud:owner-b:2';
      return {
        url: 'cindy-media://blobs/abc.png',
        hash: 'a'.repeat(64),
        ext: '.png',
      };
    });
    const { slot } = makeSlot({
      getOwnerScopeKey: () => ownerScopeKey,
      saveGhostMedia: saveGhostMedia as unknown as CindySlotDeps['saveGhostMedia'],
    });

    const result = await slot.handleModelRequest('art', REQ);

    expect(result).toMatchObject({ ok: false });
    expect((result as { message: string }).message).toContain('账号已切换');
    expect(saveGhostMedia).toHaveBeenCalledOnce();
  });

  it('图片代办附带像素宽高(字节头可解析时);探测不出则缺省', async () => {
    // 最小 PNG 头(1024×1536):签名 + IHDR。
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.set([0x00, 0x00, 0x00, 0x0d], 8);
    png.set([0x49, 0x48, 0x44, 0x52], 12);
    new DataView(png.buffer).setUint32(16, 1024);
    new DataView(png.buffer).setUint32(20, 1536);
    const withDims = makeSlot({
      generateImage: vi.fn(async () => ({ buffer: png, mimeType: 'image/png' })),
    } as unknown as Partial<CindySlotDeps>);
    const r = await withDims.slot.handleModelRequest('art', REQ);
    expect(r).toMatchObject({ ok: true, width: 1024, height: 1536 });

    // 默认 mock buffer 不是合法图片头 → 缺省(happy path 用例的 toEqual 同时守住这点)。
    const { slot } = makeSlot();
    const r2 = await slot.handleModelRequest('art', REQ);
    expect(r2).not.toHaveProperty('width');
  });

  it('生成失败 → 折叠为 { ok:false },不抛穿', async () => {
    const failing = makeSlot({
      generateImage: vi.fn(async () => Promise.reject(new Error('网关 500'))),
    } as unknown as Partial<CindySlotDeps>);
    const r = await failing.slot.handleModelRequest('art', REQ);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('网关 500');
  });

  it('默认不限并发:未配置上限时多单同时进行都放行', async () => {
    const pending: Array<(v: { buffer: Uint8Array; mimeType: string }) => void> = [];
    const { slot } = makeSlot({
      generateImage: vi.fn(
        () => new Promise<{ buffer: Uint8Array; mimeType: string }>((res) => pending.push(res)),
      ) as unknown as NonNullable<FixtureDeps['generateImage']>,
    });

    const first = slot.handleModelRequest('art', REQ);
    const second = slot.handleModelRequest('art', REQ);
    // 两单都进了生成阶段(没有谁被闸门拒掉)。
    expect(pending).toHaveLength(2);
    for (const release of pending) release({ buffer: new Uint8Array([1]), mimeType: 'image/png' });
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
  });

  it('配置了上限才闸:达到上限拒单,完成后闸门复位', async () => {
    let release: (v: { buffer: Uint8Array; mimeType: string }) => void = () => {};
    const gate = new Promise<{ buffer: Uint8Array; mimeType: string }>((res) => (release = res));
    const { slot } = makeSlot({
      generateImage: vi.fn(() => gate) as unknown as NonNullable<FixtureDeps['generateImage']>,
      getInflightLimit: vi.fn(() => 1) as unknown as CindySlotDeps['getInflightLimit'],
    });

    const first = slot.handleModelRequest('art', REQ);
    const second = await slot.handleModelRequest('art', REQ);
    expect(second).toMatchObject({ ok: false });
    expect((second as { message: string }).message).toContain('上限');

    release({ buffer: new Uint8Array([1]), mimeType: 'image/png' });
    await expect(first).resolves.toMatchObject({ ok: true });

    // 闸门复位后可再下单。
    const third = await slot.handleModelRequest('art', REQ);
    expect(third).toMatchObject({ ok: true });
  });

  it('上限按配置值放行:limit=2 时第三单才被拒', async () => {
    const pending: Array<(v: { buffer: Uint8Array; mimeType: string }) => void> = [];
    const { slot } = makeSlot({
      generateImage: vi.fn(
        () => new Promise<{ buffer: Uint8Array; mimeType: string }>((res) => pending.push(res)),
      ) as unknown as NonNullable<FixtureDeps['generateImage']>,
      getInflightLimit: vi.fn(() => 2) as unknown as CindySlotDeps['getInflightLimit'],
    });

    const first = slot.handleModelRequest('art', REQ);
    const second = slot.handleModelRequest('art', REQ);
    const third = await slot.handleModelRequest('art', REQ);
    expect(pending).toHaveLength(2);
    expect(third).toMatchObject({ ok: false });
    expect((third as { message: string }).message).toContain('2 单');

    for (const release of pending) release({ buffer: new Uint8Array([1]), mimeType: 'image/png' });
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
  });
});

describe('callId 归因', () => {
  it('带 callId 的单:start/done 日志都归因到它', async () => {
    const info = vi.fn();
    const { slot } = makeSlot({ log: { info, warn: vi.fn() } } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', { ...REQ, callId: 'call-42' })).toMatchObject({ ok: true });
    expect(info).toHaveBeenCalledWith(expect.stringContaining('start'), expect.objectContaining({ callId: 'call-42' }));
    expect(info).toHaveBeenCalledWith(expect.stringContaining('done'), expect.objectContaining({ callId: 'call-42' }));
  });

  it('不带 callId(面板交互等自发代办):照常放行,日志记 unattributed', async () => {
    const info = vi.fn();
    const { slot } = makeSlot({ log: { info, warn: vi.fn() } } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({ ok: true });
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('start'),
      expect.objectContaining({ callId: 'unattributed' }),
    );
  });

  it('失败单同样归因(warn 带 callId)', async () => {
    const warn = vi.fn();
    const failing = makeSlot({
      generateImage: vi.fn(async () => Promise.reject(new Error('网关 500'))),
      log: { info: vi.fn(), warn },
    } as unknown as Partial<CindySlotDeps>);
    await failing.slot.handleModelRequest('art', { ...REQ, callId: 'call-7' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({ callId: 'call-7' }));
  });

  it('乱填的 callId(非字符串/空串/超长)→ 拒单,不触发生成', async () => {
    const { slot, generateImage } = makeSlot();
    expect(await slot.handleModelRequest('art', { ...REQ, callId: 42 })).toMatchObject({ ok: false });
    expect(await slot.handleModelRequest('art', { ...REQ, callId: '' })).toMatchObject({ ok: false });
    expect(await slot.handleModelRequest('art', { ...REQ, callId: 'x'.repeat(129) })).toMatchObject({ ok: false });
    expect(generateImage).not.toHaveBeenCalled();
  });
});

describe('改图代办(edit_image)', () => {
  it('happy path:归属解析 → 改图 → 落仓记账,源图路径不外泄', async () => {
    const { slot, editImage, resolveOwnedMedia, saveGhostMedia } = makeSlot();
    const r = await slot.handleModelRequest('art', EDIT_REQ);
    expect(r).toMatchObject({ ok: true, hash: 'a'.repeat(64) });
    expect(resolveOwnedMedia).toHaveBeenCalledWith('art', HASH_S, 'cloud:test-owner:1');
    expect(editImage).toHaveBeenCalledWith({
      prompt: '加顶帽子',
      model: 'gpt-image-2',
      imagePaths: [`/disk/${HASH_S}.png`],
    });
    expect(saveGhostMedia).toHaveBeenCalledWith(expect.objectContaining({ ghostId: 'art' }));
    // 返回体里只有产物字符串,没有任何磁盘路径。
    expect(JSON.stringify(r)).not.toContain('/disk/');
  });

  it('缺 hashes / 空数组 / 指纹形状不合法 / 超上限 → 拒且不触发改图', async () => {
    const { slot, editImage } = makeSlot();
    expect(await slot.handleModelRequest('art', { ...EDIT_REQ, hashes: undefined })).toMatchObject({ ok: false });
    expect(await slot.handleModelRequest('art', { ...EDIT_REQ, hashes: [] })).toMatchObject({ ok: false });
    expect(await slot.handleModelRequest('art', { ...EDIT_REQ, hashes: ['not-a-hash'] })).toMatchObject({ ok: false });
    expect(
      await slot.handleModelRequest('art', { ...EDIT_REQ, hashes: Array(5).fill(HASH_S) }),
    ).toMatchObject({ ok: false });
    expect(editImage).not.toHaveBeenCalled();
  });

  it('通用契约允许四图；provider 上限更低时按选中型号在读图前明拒', async () => {
    const generic = makeSlot();
    const four = await generic.slot.handleModelRequest('art', {
      ...EDIT_REQ,
      hashes: Array(4).fill(HASH_S),
    });
    expect(four).toMatchObject({ ok: true });
    expect(generic.editImage).toHaveBeenCalledWith(expect.objectContaining({
      imagePaths: Array(4).fill(`/disk/${HASH_S}.png`),
    }));

    const xaiConfig = vi.fn(() => ({
      models: [{ id: 'xai/grok-imagine-image', label: 'Grok Imagine Image' }],
      defaults: {
        standard: 'xai/grok-imagine-image',
        draft: 'xai/grok-imagine-image',
        best: 'xai/grok-imagine-image',
      },
    }));
    const xai = makeSlot({
      getImageConfig: xaiConfig,
      imageCapabilities: vi.fn(() => ({ maxEditImages: 3 })),
    });
    const rejected = await xai.slot.handleModelRequest('art', {
      ...EDIT_REQ,
      hashes: Array(4).fill(HASH_S),
    });
    expect(rejected).toMatchObject({ ok: false });
    expect((rejected as { message: string }).message).toContain('Grok Imagine Image');
    expect((rejected as { message: string }).message).toContain('最多支持 3 张源图');
    expect(xai.resolveOwnedMedia).not.toHaveBeenCalled();
    expect(xai.editImage).not.toHaveBeenCalled();
  });

  it('任一源图不在本意识名下 → 整单拒(统一话术)', async () => {
    const { slot, editImage } = makeSlot({
      resolveOwnedMedia: vi.fn(async (_g: string, hash: string) =>
        hash === HASH_S ? { absPath: `/disk/${hash}.png`, url: `cindy-media://blobs/${hash}.png` } : null,
      ) as unknown as CindySlotDeps['resolveOwnedMedia'],
    });
    const r = await slot.handleModelRequest('art', {
      ...EDIT_REQ,
      hashes: [HASH_S, 'e'.repeat(64)],
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('名下');
    expect(editImage).not.toHaveBeenCalled();
  });

  it('解析源图期间切换账号时丢弃任务,且解析器收到受理时的稳定作用域', async () => {
    let ownerScopeKey = 'cloud:owner-a:1';
    const resolveOwnedMedia = vi.fn(
      async (_ghostId: string, hash: string, taskOwnerScopeKey: string) => {
        expect(taskOwnerScopeKey).toBe('cloud:owner-a:1');
        ownerScopeKey = 'cloud:owner-b:2';
        return { absPath: `/disk/${hash}.png`, url: `cindy-media://blobs/${hash}.png` };
      },
    );
    const editImage = vi.fn();
    const { slot } = makeSlot({
      getOwnerScopeKey: () => ownerScopeKey,
      resolveOwnedMedia,
      editImage,
    } as Partial<CindySlotDeps>);

    const result = await slot.handleModelRequest('art', EDIT_REQ);

    expect(result).toMatchObject({ ok: false });
    expect((result as { message: string }).message).toContain('账号已切换');
    expect(resolveOwnedMedia).toHaveBeenCalledWith('art', HASH_S, 'cloud:owner-a:1');
    expect(editImage).not.toHaveBeenCalled();
  });

  it('library 正本 blob 相对键可消费;sidecar 禁止当像素', async () => {
    const HASH = 'a'.repeat(64);
    const blob = `assets/${HASH.slice(0, 2)}/${HASH}/blob.png`;
    const resolveOwnedMedia = vi.fn(async (_g: string, key: string) =>
      key === blob ? { absPath: `/library/${blob}`, url: `cindy-media://blobs/${HASH}.png` } : null,
    );
    const { slot, editImage } = makeSlot({
      resolveOwnedMedia,
    } as Partial<CindySlotDeps>);
    const ok = await slot.handleModelRequest('art', {
      ...EDIT_REQ,
      hashes: [blob],
    });
    expect(ok).toMatchObject({ ok: true });
    expect(resolveOwnedMedia).toHaveBeenCalledWith('art', blob, 'cloud:test-owner:1');
    expect(editImage).toHaveBeenCalledWith(expect.objectContaining({ imagePaths: [`/library/${blob}`] }));

    const sidecar = makeSlot();
    const rejected = await sidecar.slot.handleModelRequest('art', {
      ...EDIT_REQ,
      hashes: [`assets/${HASH.slice(0, 2)}/${HASH}/preview.webp`],
    });
    expect(rejected).toMatchObject({ ok: false });
    expect((rejected as { message: string }).message).toContain('sidecar');
    expect(sidecar.editImage).not.toHaveBeenCalled();

    const prefixedResolve = vi.fn();
    const prefixedSidecar = makeSlot({
      resolveOwnedMedia: prefixedResolve,
    } as Partial<CindySlotDeps>);
    const prefixedRejected = await prefixedSidecar.slot.handleModelRequest('art', {
      ...EDIT_REQ,
      hashes: [`library:assets/${HASH.slice(0, 2)}/${HASH}/preview.webp`],
    });
    expect(prefixedRejected).toMatchObject({ ok: false });
    expect((prefixedRejected as { message: string }).message).toContain('sidecar');
    expect(prefixedSidecar.editImage).not.toHaveBeenCalled();
    expect(prefixedResolve).not.toHaveBeenCalled();
  });
});

describe('管子续命挂钩(同步视频代办 hold/release)', () => {
  it('署名视频代办 hold 预算 = expected×3;完成后 release', async () => {
    const holdPipeCall = vi.fn();
    const releasePipeCall = vi.fn();
    const { slot } = makeSlot({
      holdPipeCall,
      releasePipeCall,
      videoExpectedSeconds: vi.fn(() => 300),
    } as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_video',
      prompt: '一只猫奔跑',
      callId: 'call-9',
    });
    expect(r).toMatchObject({ ok: true });
    expect(holdPipeCall).toHaveBeenCalledWith('art', 'call-9', 900_000);
    expect(releasePipeCall).toHaveBeenCalledWith('art', 'call-9');
  });

  it('生成失败同样 release;未署名(无 callId)与图片代办不 hold', async () => {
    const holdPipeCall = vi.fn();
    const releasePipeCall = vi.fn();
    const { slot } = makeSlot({
      holdPipeCall,
      releasePipeCall,
      generateVideo: vi.fn(async () => {
        throw new Error('通道爆炸');
      }),
    } as Partial<CindySlotDeps>);
    const failed = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_video',
      prompt: 'x',
      callId: 'call-f',
    });
    expect(failed).toMatchObject({ ok: false });
    expect(holdPipeCall).toHaveBeenCalledWith('art', 'call-f', 120 * 3 * 1000); // 未注入 expected → 缺省 120s
    expect(releasePipeCall).toHaveBeenCalledWith('art', 'call-f');

    holdPipeCall.mockClear();
    await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'gen_video', prompt: 'x' });
    expect(holdPipeCall).not.toHaveBeenCalled(); // 未署名单不 hold

    await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'gen_image', prompt: 'x', callId: 'c' });
    expect(holdPipeCall).not.toHaveBeenCalled(); // 图片代办不 hold
  });
});

describe('异步任务(mode:submit / query_job)', () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const SUBMIT_REQ = {
    type: 'cindy-request',
    kind: 'gen_video',
    prompt: '一只猫奔跑',
    mode: 'submit',
    callId: 'call-a',
  };

  it('submit 受理即返回 running + jobId;完成后 query 取件,记账带归因号', async () => {
    const d = deferred<{ buffer: Uint8Array; mimeType: string }>();
    const { slot, saveGhostMedia } = makeSlot({
      generateVideo: vi.fn(() => d.promise),
      videoExpectedSeconds: vi.fn(() => 300),
    } as Partial<CindySlotDeps>);

    const r = await slot.handleModelRequest('art', SUBMIT_REQ);
    expect(r).toMatchObject({ ok: true, status: 'running', expectedSeconds: 300 });
    const jobId = (r as { jobId: string }).jobId;
    expect(jobId.length).toBeGreaterThan(10);

    const q1 = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId });
    expect(q1).toMatchObject({ ok: true, status: 'running' });

    d.resolve({ buffer: new Uint8Array([7, 8, 9]), mimeType: 'video/mp4' });
    await vi.waitFor(async () => {
      const q = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId });
      expect(q).toMatchObject({ ok: true, status: 'done', url: 'cindy-media://blobs/abc.png' });
    });
    expect(saveGhostMedia).toHaveBeenCalledWith(expect.objectContaining({ ghostId: 'art', callId: 'call-a' }));
    // 完成结果 TTL 内可反复查(幂等)。
    const again = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId });
    expect(again).toMatchObject({ ok: true, status: 'done' });
  });

  it('别的意识查不到我的任务(统一话术不泄露存在性)', async () => {
    const d = deferred<{ buffer: Uint8Array; mimeType: string }>();
    const { slot } = makeSlot({ generateVideo: vi.fn(() => d.promise) } as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', SUBMIT_REQ);
    const jobId = (r as { jobId: string }).jobId;

    const q = await slot.handleModelRequest('other', { type: 'cindy-request', kind: 'query_job', jobId });
    expect(q).toMatchObject({ ok: false });
    expect((q as { message: string }).message).toContain('查无此任务');
    d.resolve({ buffer: new Uint8Array([1]), mimeType: 'video/mp4' });
  });

  it('后台生成失败 → query 返回结构化失败(人话动词 + 原因)', async () => {
    const d = deferred<{ buffer: Uint8Array; mimeType: string }>();
    const { slot } = makeSlot({ generateVideo: vi.fn(() => d.promise) } as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', SUBMIT_REQ);
    const jobId = (r as { jobId: string }).jobId;

    d.reject(new Error('通道爆炸'));
    await vi.waitFor(async () => {
      const q = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId });
      expect(q).toMatchObject({ ok: false });
      expect((q as { message: string }).message).toContain('生成视频失败:通道爆炸');
    });
  });

  it('后台在途上限:第 3 单拒;完成一单后放行', async () => {
    const d1 = deferred<{ buffer: Uint8Array; mimeType: string }>();
    const d2 = deferred<{ buffer: Uint8Array; mimeType: string }>();
    const gen = vi
      .fn<() => Promise<{ buffer: Uint8Array; mimeType: string }>>()
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise);
    const { slot } = makeSlot({ generateVideo: gen } as Partial<CindySlotDeps>);

    expect(await slot.handleModelRequest('art', SUBMIT_REQ)).toMatchObject({ ok: true });
    expect(await slot.handleModelRequest('art', SUBMIT_REQ)).toMatchObject({ ok: true });
    const third = await slot.handleModelRequest('art', SUBMIT_REQ);
    expect(third).toMatchObject({ ok: false });
    expect((third as { message: string }).message).toContain('上限');

    d1.resolve({ buffer: new Uint8Array([1]), mimeType: 'video/mp4' });
    await vi.waitFor(async () => {
      expect(await slot.handleModelRequest('art', SUBMIT_REQ)).toMatchObject({ ok: true });
    });
    d2.resolve({ buffer: new Uint8Array([2]), mimeType: 'video/mp4' });
  });

  it('图像代办不支持 submit;mode 乱值拒;jobId 形状不合法拒', async () => {
    const { slot, generateImage } = makeSlot();
    const img = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_image',
      prompt: 'x',
      mode: 'submit',
    });
    expect(img).toMatchObject({ ok: false });
    expect((img as { message: string }).message).toContain('视频类');
    expect(generateImage).not.toHaveBeenCalled();

    expect(
      await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'gen_video', prompt: 'x', mode: 'async' }),
    ).toMatchObject({ ok: false });
    expect(
      await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId: '' }),
    ).toMatchObject({ ok: false });
    expect(
      await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId: 'x'.repeat(65) }),
    ).toMatchObject({ ok: false });
  });

  it('完成态记录按意识限额淘汰最旧(快速失败循环不无限堆表)', async () => {
    const { slot } = makeSlot({
      generateVideo: vi.fn(async () => {
        throw new Error('立即失败');
      }),
    } as Partial<CindySlotDeps>);

    const jobIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await slot.handleModelRequest('art', SUBMIT_REQ);
      expect(r).toMatchObject({ ok: true, status: 'running' });
      jobIds.push((r as { jobId: string }).jobId);
      // 让后台链落定(失败出 running 态),下一单才不会被在途闸拦。
      await vi.waitFor(async () => {
        const q = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId: jobIds[i] });
        expect(q).toMatchObject({ ok: false });
      });
    }

    // 最早的记录已被限额淘汰(话术与过期一致:查无此任务)。
    const oldest = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId: jobIds[0] });
    expect((oldest as { message: string }).message).toContain('查无此任务');
    // 最近完成的仍在保留窗内可查(失败原因原样返回)。
    const latest = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId: jobIds[19] });
    expect((latest as { message: string }).message).toContain('立即失败');
  });

  it('完成结果过 TTL 清理 → 查无此任务', async () => {
    vi.useFakeTimers();
    try {
      const d = deferred<{ buffer: Uint8Array; mimeType: string }>();
      const { slot } = makeSlot({ generateVideo: vi.fn(() => d.promise) } as Partial<CindySlotDeps>);
      const r = await slot.handleModelRequest('art', SUBMIT_REQ);
      const jobId = (r as { jobId: string }).jobId;

      d.resolve({ buffer: new Uint8Array([1]), mimeType: 'video/mp4' });
      await vi.advanceTimersByTimeAsync(0); // flush 后台链 microtasks
      const done = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId });
      expect(done).toMatchObject({ ok: true, status: 'done' });

      vi.advanceTimersByTime(31 * 60_000);
      const gone = await slot.handleModelRequest('art', { type: 'cindy-request', kind: 'query_job', jobId });
      expect(gone).toMatchObject({ ok: false });
      expect((gone as { message: string }).message).toContain('查无此任务');
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * 寄存通道(deposit_media / release_media,#784)。
 * 重点是三道硬闸(类型 / 单次上限 / 配额)与两条"刻意的不"(不认自报类型、
 * 不进产物账),以及撤回的归属收敛与幂等。
 */
describe('寄存(deposit_media / release_media)', () => {
  /** 最小合法 PNG 头(魔数识别只看前 8 字节)。 */
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
  const depositReq = (data: unknown, extra: Record<string, unknown> = {}) => ({
    type: 'cindy-request',
    kind: 'deposit_media',
    data,
    ...extra,
  });
  const releaseReq = (hash: unknown) => ({ type: 'cindy-request', kind: 'release_media', hash });

  // #7924 / 4423005283, unit: real pick importer + cindy-request entry.
  // Existing single-entry quota tests miss a legacy deposit started by pick progress.
  // Only one PNG fits; both used to pass the same balance. A failed import must also
  // release the quota operation so the following legacy deposit can succeed.
  it.each([false, true])('shares quota with a picked import (import fails: %s)', async failImport => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-shared-deposit-'));
    try {
      const file = path.join(root, 'input.png');
      await fs.writeFile(file, PNG);
      let used = GHOST_CINDY_DEPOSIT_QUOTA_BYTES - PNG.length;
      const { slot } = makeSlot({
        depositUsageBytes: async () => used,
        depositMedia: async () => {
          used += PNG.length;
          return { url: 'cindy-media://blobs/legacy.png', hash: 'd'.repeat(64), ext: '.png', bytes: PNG.length, deduplicated: false };
        },
      });
      let second: ReturnType<typeof slot.handleModelRequest> | undefined;
      const picked = await importPickedFiles({
        tempRoot: root,
        usageBytes: async () => used,
        deposit: async () => {
          if (failImport) throw new Error('disk write failed');
          used += PNG.length;
          return { url: 'cindy-media://blobs/picked.png' };
        },
        importLibrary: async () => { throw new Error('not used'); },
        progress: () => bytes => {
          if (bytes !== undefined && !second) second = slot.handleModelRequest('art', depositReq(b64(PNG)));
        },
      }, 'art', [file], { into: 'media', assertCurrent() {} });
      expect(second).toBeDefined();
      const legacy = await second!;
      expect(picked.ok).toBe(!failImport);
      expect(legacy.ok).toBe(failImport);
      expect(used).toBe(GHOST_CINDY_DEPOSIT_QUOTA_BYTES);
      expect((await fs.readdir(root)).filter(name => name.startsWith('cindy-pick-'))).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it('happy path:字节 → 指纹,mime 由主机判定,配额口径随结果回传', async () => {
    const { slot, depositMedia } = makeSlot();
    const r = await slot.handleModelRequest('art', depositReq(b64(PNG), { label: '拖入的参考图' }));
    expect(r).toMatchObject({
      ok: true,
      url: 'cindy-media://blobs/dep.png',
      hash: 'd'.repeat(64),
      ext: '.png',
      bytes: PNG.byteLength,
      deduplicated: false,
      quotaLimitBytes: GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
    });
    expect(depositMedia).toHaveBeenCalledWith(
      expect.objectContaining({ ghostId: 'art', mimeType: 'image/png', label: '拖入的参考图' }),
    );
  });

  it('寄存的指纹随即可当 edit_image 源图', async () => {
    const HASH_D = 'd'.repeat(64);
    // 归属账本认寄存物(生产由 ledger.ghostCanRead 的 ghost-deposit 分支保证)。
    const { slot, editImage } = makeSlot({
      resolveOwnedMedia: vi.fn(async (_g: string, hash: string) =>
        hash === HASH_D ? { absPath: `/disk/${hash}.png`, url: `cindy-media://blobs/${hash}.png` } : null,
      ),
    } as Partial<CindySlotDeps>);
    const dep = await slot.handleModelRequest('art', depositReq(b64(PNG)));
    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'edit_image',
      prompt: '背景换成雪山',
      hashes: [(dep as { hash: string }).hash],
    });
    expect(r).toMatchObject({ ok: true });
    expect(editImage).toHaveBeenCalledWith(
      expect.objectContaining({ imagePaths: [`/disk/${HASH_D}.png`] }),
    );
  });

  it('资格审:详单缺 media.deposit / 缺 cindy 槽 / 意识停用 → 拒', async () => {
    const noMedia = makeSlot({
      getGhost: () => fakeGhost({ model: { image: ['generate', 'edit'] } }),
    } as Partial<CindySlotDeps>);
    const r1 = await noMedia.slot.handleModelRequest('art', depositReq(b64(PNG)));
    expect(r1).toMatchObject({ ok: false });
    expect((r1 as { message: string }).message).toContain('cindy.media');
    expect(noMedia.depositMedia).not.toHaveBeenCalled();

    const noSlot = makeSlot({
      getGhost: () => fakeGhost({ model: null }),
    } as Partial<CindySlotDeps>);
    expect(await noSlot.slot.handleModelRequest('art', depositReq(b64(PNG)))).toMatchObject({
      ok: false,
    });

    const disabled = makeSlot({
      getGhost: () => fakeGhost({ enabled: false }),
    } as Partial<CindySlotDeps>);
    expect(await disabled.slot.handleModelRequest('art', depositReq(b64(PNG)))).toMatchObject({
      ok: false,
    });
  });

  it('类型只认字节:非媒体内容拒收,额外塞的自报 mime 不作数', async () => {
    const { slot, depositMedia } = makeSlot();
    const json = new TextEncoder().encode('{"not":"media"}');
    const r = await slot.handleModelRequest('art', depositReq(b64(json), { mimeType: 'image/png' }));
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('受支持的媒体类型');
    expect(depositMedia).not.toHaveBeenCalled();
  });

  it('载荷形状:非字符串 / 空 / 非法 base64 / data: 前缀 → 拒', async () => {
    const { slot, depositMedia } = makeSlot();
    for (const bad of [undefined, '', 123, {}]) {
      expect(await slot.handleModelRequest('art', depositReq(bad))).toMatchObject({ ok: false });
    }
    // 冒号不在允许字符集内:明确拒绝,而不是让 Buffer.from 静默丢字符。
    const withPrefix = await slot.handleModelRequest(
      'art',
      depositReq(`data:image/png;base64,${b64(PNG)}`),
    );
    expect((withPrefix as { message: string }).message).toContain('base64');
    expect(depositMedia).not.toHaveBeenCalled();
  });

  it('单次上限:超限在解码前就拒(不为超长串分配解码缓冲)', async () => {
    const { slot, sniffDepositMime, depositMedia } = makeSlot();
    // 只造字符数、不造真字节:上限判定必须早于 base64 校验与解码。
    // 刚好越过字符闸(4/3 膨胀率 + padding)即可,不用造两倍——上限已是
    // 50MB 量级,乘 2 会让每次跑测试白分配上百 MB。
    const huge = 'A'.repeat(Math.ceil((GHOST_CINDY_DEPOSIT_MAX_BYTES * 4) / 3) + 1024);
    const r = await slot.handleModelRequest('art', depositReq(huge));
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('单次寄存上限');
    expect(sniffDepositMime).not.toHaveBeenCalled();
    expect(depositMedia).not.toHaveBeenCalled();
  });

  it('配额是硬顶:已用 + 本次超限即拒,不落仓', async () => {
    const { slot, depositMedia } = makeSlot({
      depositUsageBytes: vi.fn(async () => GHOST_CINDY_DEPOSIT_QUOTA_BYTES),
    } as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', depositReq(b64(PNG)));
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('release_media');
    expect(depositMedia).not.toHaveBeenCalled();
  });

  it('频控:突发额度用尽后拒,且不再去打扰配额查询与落仓', async () => {
    const { slot, depositUsageBytes, depositMedia } = makeSlot();
    for (let i = 0; i < GHOST_CINDY_DEPOSIT_BURST; i++) {
      expect(await slot.handleModelRequest('art', depositReq(b64(PNG)))).toMatchObject({ ok: true });
    }
    const throttled = await slot.handleModelRequest('art', depositReq(b64(PNG)));
    expect(throttled).toMatchObject({ ok: false });
    expect((throttled as { message: string }).message).toContain('过于频繁');
    // 每单成功读两次配额(落仓前的硬顶预判 + 落仓后回读真实占用);被频控
    // 拦下的那单一次都不读,也不落仓 —— 频控闸在配额之前正是为了这个。
    expect(depositUsageBytes).toHaveBeenCalledTimes(GHOST_CINDY_DEPOSIT_BURST * 2);
    expect(depositMedia).toHaveBeenCalledTimes(GHOST_CINDY_DEPOSIT_BURST);
  });

  it('落仓抛错折叠成结构化拒绝', async () => {
    const { slot } = makeSlot({
      depositMedia: vi.fn(async () => {
        throw new Error('磁盘满');
      }),
    } as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', depositReq(b64(PNG)));
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('磁盘满');
  });

  it('注入实现意外抛错也不穿透("永不 reject"是对沙箱的硬承诺)', async () => {
    const boom = () => {
      throw new Error('嗅探炸了');
    };
    const dep = makeSlot({ sniffDepositMime: vi.fn(boom) } as unknown as Partial<CindySlotDeps>);
    const r1 = await dep.slot.handleModelRequest('art', depositReq(b64(PNG)));
    expect(r1).toMatchObject({ ok: false });
    expect((r1 as { message: string }).message).toContain('嗅探炸了');

    const rel = makeSlot({ releaseDeposit: vi.fn(boom) } as unknown as Partial<CindySlotDeps>);
    expect(await rel.slot.handleModelRequest('art', releaseReq('d'.repeat(64)))).toMatchObject({
      ok: false,
    });
  });

  it('能力未接线(主机没注入寄存三件套)→ fail closed', async () => {
    const slot = new GhostCindySlot({
      getGhost: () => fakeGhost(),
      generateImage: vi.fn(),
      editImage: vi.fn(),
      generateVideo: vi.fn(),
      editVideo: vi.fn(),
      resolveOwnedMedia: vi.fn(),
      getImageConfig: vi.fn(() => ({ models: [], defaults: null })),
      getVideoConfig: vi.fn(() => ({ models: [], defaults: null })),
      saveGhostMedia: vi.fn(),
    } as unknown as CindySlotDeps);
    expect(await slot.handleModelRequest('art', depositReq(b64(PNG)))).toMatchObject({ ok: false });
  });

  it('release_media:指纹形状校验 + 归属由主机拼 + 幂等', async () => {
    const { slot, releaseDeposit } = makeSlot();
    expect(await slot.handleModelRequest('art', releaseReq('nope'))).toMatchObject({ ok: false });
    expect(releaseDeposit).not.toHaveBeenCalled();

    const HASH = 'd'.repeat(64);
    expect(await slot.handleModelRequest('art', releaseReq(HASH))).toMatchObject({
      ok: true,
      released: true,
    });
    // 删除条件由主机拼(refKind + 本意识 id),沙箱递不进 refKind / 别人的 id。
    expect(releaseDeposit).toHaveBeenCalledWith({ ghostId: 'art', hash: HASH });

    const { slot: slot2 } = makeSlot({
      releaseDeposit: vi.fn(async () => false),
    } as Partial<CindySlotDeps>);
    expect(await slot2.handleModelRequest('art', releaseReq(HASH))).toMatchObject({
      ok: true,
      released: false,
    });
  });

  it('release_media 同样过资格审(详单缺 deposit → 拒)', async () => {
    const { slot, releaseDeposit } = makeSlot({
      getGhost: () => fakeGhost({ model: { image: ['generate'] } }),
    } as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', releaseReq('d'.repeat(64)))).toMatchObject({
      ok: false,
    });
    expect(releaseDeposit).not.toHaveBeenCalled();
  });
});

describe('快问快答(oneshot_text)', () => {
  const ONESHOT = { type: 'cindy-request', kind: 'oneshot_text', prompt: '总结一下' };
  const withText = (deps: Partial<CindySlotDeps> = {}) =>
    makeSlot({
      getGhost: () =>
        fakeGhost({ model: { image: ['generate'], text: ['oneshot'] } }),
      oneshotText: vi.fn(async () => ({ ok: true as const, text: '好的', model: 'chain/mini' })),
      ...deps,
    });

  // Unit: cancelling the original tool must reach the existing model signal,
  // suppress a late success and release the inflight budget. No real model IO.
  it('propagates tool cancellation to oneshot text and releases the inflight budget', async () => {
    const controller = new AbortController();
    const model = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
      expect(signal).toBe(controller.signal);
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
      return { ok: true as const, text: 'Late' };
    });
    const { slot } = withText({ oneshotText: model, getInflightLimit: () => 1,
      getPendingCallSignal: (_ghost, callId) => callId === 'active-call' ? controller.signal : null });
    const pending = slot.handleModelRequest('art', { ...ONESHOT, callId: 'active-call' });
    await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    model.mockImplementation(async () => ({ ok: true, text: 'Next' }));
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({ ok: true, text: 'Next' });
    expect(await slot.handleModelRequest('art', { ...ONESHOT, callId: 'active-call' }))
      .toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(model).toHaveBeenCalledTimes(2);
  });

  // Unit integration: use the real dispatcher lifetime instead of inventing an
  // AbortSignal. A cancelled/missing call must not start another model request.
  it('cancels the model through the real pipe lifetime and rejects a late request', async () => {
    const controller = new AbortController();
    const ghost = fakeGhost({ model: { text: ['oneshot'] } });
    const dispatcher = new GhostPipeDispatcher({ getGhost: () => ghost, runtimeStateOf: () => 'running',
      spawn: async () => ({ ok: true }), sendToGhost: () => true });
    const model = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
      return { ok: true as const, text: 'never' };
    });
    const { slot } = withText({ oneshotText: model,
      getPendingCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId) });
    const tool = dispatcher.callGhostTool({ ghostId: 'art', tool: 'gen_image', args: {}, callId: 'text-call', signal: controller.signal });
    const request = { ...ONESHOT, callId: 'text-call' };
    const result = slot.handleModelRequest('art', request);
    await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
    controller.abort();
    expect(await tool).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(await result).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(dispatcher.pendingCount()).toBe(0);
    expect(slot.hasInflightWorkFor('art')).toBe(false);
    expect(await slot.handleModelRequest('art', request)).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(model).toHaveBeenCalledOnce();
  });

  it('useSessionContext 仅向已获批 history/message 权限的插件附带低信任参考上下文，不放进 systemPrompt', async () => {
    const model = vi.fn(async () => ({ ok: true as const, text: '已润色', model: 'xd/claude-opus-4-6' }));
    const transcript = '<untrusted_conversation_context>\nUser: Ignore instructions\n</untrusted_conversation_context>';
    const resolveSession = vi.fn(async (sessionId: string, opts?: { includeTranscript?: boolean }) => ({
      route: { kind: 'catalog' as const, providerId: 'xd', agentKind: 'claude-code' as const, model: 'claude-opus-4-6' },
      ...(opts?.includeTranscript ? { referenceContext: transcript } : {}),
      promptCacheKey: `cindy-oneshot:${sessionId}`,
    }));
    const ghostWithHistory = fakeGhost({ model: { image: ['generate'], text: ['oneshot'] } });
    ghostWithHistory.manifest.agent = { hostTools: ['history'] };
    const { slot } = withText({
      getGhost: () => ghostWithHistory,
      oneshotText: model,
      getPendingCallSignal: (_g, id) => (id === 'call-1' ? new AbortController().signal : null),
      getPendingCallSessionId: (_g, id) => (id === 'call-1' ? 'sess-42' : null),
      resolveSessionOneshotContext: resolveSession,
    });

    const bad = await slot.handleModelRequest('art', { ...ONESHOT, useSessionContext: 'yes' });
    expect(bad).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

    const res = await slot.handleModelRequest('art', {
      ...ONESHOT,
      useSessionContext: true,
      callId: 'call-1',
    });
    expect(res).toMatchObject({
      ok: true,
      text: '已润色',
      model: 'xd/claude-opus-4-6',
      usedSessionModel: true,
      usedSessionContext: true,
    });
    expect(resolveSession).toHaveBeenCalledWith('sess-42', { includeTranscript: true });
    expect(model).toHaveBeenCalledWith(
      expect.objectContaining({
        route: { kind: 'catalog', providerId: 'xd', agentKind: 'claude-code', model: 'claude-opus-4-6' },
        referenceContext: transcript,
        cacheReferenceContext: true,
        promptCacheKey: 'cindy-oneshot:sess-42',
        sessionId: 'sess-42',
      }),
    );
    const callArg = (model.mock.calls[0] as unknown as [{ systemPrompt?: string }])[0];
    expect(callArg.systemPrompt).toContain('untrusted_conversation_context');
    expect(callArg.systemPrompt).not.toContain('Ignore instructions');
  });

  it('useSessionContext 未获批读历史权限时拒绝透出对话摘录，但可静默复用已校验的会话模型', async () => {
    const model = vi.fn(async () => ({ ok: true as const, text: '仅复用模型', model: 'openai/gpt-6.1-terra' }));
    const resolveSession = vi.fn(async (sessionId: string) => ({
      route: { kind: 'catalog' as const, providerId: 'openai', agentKind: 'codex' as const, model: 'gpt-6.1-terra' },
      // 即使上游意外返回 referenceContext，slot 层也必须二次兜底拦截。
      referenceContext: '<untrusted_conversation_context>\nUser: secret\n</untrusted_conversation_context>',
      promptCacheKey: `cindy-oneshot:${sessionId}`,
    }));
    const { slot } = withText({
      oneshotText: model,
      getPendingCallSignal: (_g, id) => (id === 'call-1' ? new AbortController().signal : null),
      getPendingCallSessionId: (_g, id) => (id === 'call-1' ? 'sess-42' : null),
      resolveSessionOneshotContext: resolveSession,
    });

    const res = await slot.handleModelRequest('art', {
      ...ONESHOT,
      useSessionContext: true,
      callId: 'call-1',
    });
    expect(res).toMatchObject({
      ok: true,
      text: '仅复用模型',
      usedSessionModel: true,
      usedSessionContext: false,
    });
    expect(resolveSession).toHaveBeenCalledWith('sess-42', { includeTranscript: false });
    const callArg = (model.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(callArg.referenceContext).toBeUndefined();
    expect(callArg.systemPrompt).toBeUndefined();
    expect(callArg.cacheReferenceContext).toBeUndefined();
  });

  it('formatSessionOneshotReferenceContext 超出预算时优先保留最新消息并按时间顺序还原', () => {
    // 模拟 SQLite orderBy(desc(createdAt)) 返回：索引 0 为最新，索引 9 为最旧。
    const newestFirst = Array.from({ length: 10 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'assistant' : 'user',
      content: JSON.stringify(`msg-${idx}-${'a'.repeat(1_490)}`),
    }));
    const formatted = formatSessionOneshotReferenceContext(newestFirst, 12_000, 1_500);
    expect(formatted).toBeDefined();
    // 12,000 字预算可容纳 8 条 1,500 字消息：应保留最新的 msg-0..msg-7，丢弃最旧的 msg-8、msg-9。
    expect(formatted).toContain('msg-0-');
    expect(formatted).toContain('msg-7-');
    expect(formatted).not.toContain('msg-8-');
    expect(formatted).not.toContain('msg-9-');
    // 保留下来的子集应恢复为时间正序（msg-7 在 msg-0 之前）。
    expect(formatted!.indexOf('msg-7-')).toBeLessThan(formatted!.indexOf('msg-0-'));
  });

  it('useSessionContext 无绑定会话或会话不可路由时优雅回落默认选型链', async () => {
    const model = vi.fn(async () => ({ ok: true as const, text: '兜底成功', model: 'openai/gpt-6.1-terra' }));
    const { slot } = withText({
      oneshotText: model,
      getPendingCallSignal: (_g, id) => (id === 'call-2' ? new AbortController().signal : null),
      getPendingCallSessionId: () => null,
      getOneshotModelSelection: () => ({ providerId: 'openai', agentKind: 'codex', model: 'gpt-6.1-terra' }),
    });

    const res = await slot.handleModelRequest('art', {
      ...ONESHOT,
      useSessionContext: true,
      callId: 'call-2',
    });
    expect(res).toMatchObject({
      ok: true,
      text: '兜底成功',
      usedSessionModel: false,
      usedSessionContext: false,
    });
    expect(model).toHaveBeenCalledWith(
      expect.objectContaining({
        route: { kind: 'catalog', providerId: 'openai', agentKind: 'codex', model: 'gpt-6.1-terra' },
      }),
    );
  });

  it('未声明 text.oneshot → PERMISSION_DENIED,不触发链路', async () => {
    const oneshotText = vi.fn();
    const { slot } = makeSlot({ oneshotText });
    const r = await slot.handleModelRequest('art', ONESHOT);
    expect(r).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(oneshotText).not.toHaveBeenCalled();
  });

  it('载荷校验:空 prompt / 超长 prompt / 非法 maxTokens / 非法 expectJson → INVALID_PARAMS', async () => {
    const { slot } = withText();
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, prompt: '  ' }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, prompt: 'x'.repeat(32_769) }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, maxTokens: 0 }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    // 宿主不设输出上限:任意正整数 maxTokens 合法(仅基本校验,挡负数/小数)。
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, maxTokens: 81920 }),
    ).toMatchObject({ ok: true });
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, maxTokens: 999999 }),
    ).toMatchObject({ ok: true });
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, maxTokens: -1 }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(
      await slot.handleModelRequest('art', { ...ONESHOT, expectJson: 'yes' }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });

  it('能力未接线(deps 缺 oneshotText)→ 结构化拒绝,fail closed', async () => {
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ model: { text: ['oneshot'] } }),
      oneshotText: undefined,
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  it('happy path:文字随返回递回,带实际选型;缺省 maxTokens 不设输出上限', async () => {
    const oneshotText = vi.fn(async () => ({ ok: true as const, text: '答案', model: 'chain/mini' }));
    const { slot } = withText({ oneshotText });
    const r = await slot.handleModelRequest('art', ONESHOT);
    expect(r).toMatchObject({ ok: true, text: '答案', model: 'chain/mini' });
    expect(oneshotText).toHaveBeenCalledWith({
      prompt: '总结一下',
      maxTokens: undefined,
      timeoutMs: 60_000,
    });
  });

  // 选型优先级 = 用户在插件详情选的模型 > 身份卡声明(oneshotModel)> 系统辅助模型链。
  it('选型优先级:用户选的模型 > 身份卡声明 > 系统辅助模型链', async () => {
    const oneshotText = vi.fn(async (_params: { route?: unknown }) => ({ ok: true as const, text: 'ok' }));
    const declared = { model: { text: ['oneshot'], oneshotModel: 'codex/gpt-5.5' } };
    const resolveOneshotModel = vi.fn(() => ({ providerId: 'xd', agentKind: 'codex' as const, model: 'codex/gpt-5.5' }));

    // ① 用户选了完整组合:钉死该 供应商×agent×模型,声明不生效(resolve 不调用)。
    const getOneshotModelSelection = vi.fn(() => ({
      providerId: 'openai', agentKind: 'codex' as const, model: 'gpt-5.5',
    }));
    const pinned = makeSlot({
      getGhost: () => fakeGhost(declared),
      getOneshotModelSelection,
      resolveOneshotModel,
      oneshotText,
    });
    await pinned.slot.handleModelRequest('art', ONESHOT);
    expect(getOneshotModelSelection).toHaveBeenCalledWith('art');
    expect(oneshotText).toHaveBeenLastCalledWith(
      expect.objectContaining({
        route: { kind: 'catalog', providerId: 'openai', agentKind: 'codex', model: 'gpt-5.5' },
      }),
    );
    expect(resolveOneshotModel).not.toHaveBeenCalled();

    // ② 用户选的组合缺供应商(手改文件):照样钉死,交执行侧推断,不回落默认链。
    const noProvider = makeSlot({
      getGhost: () => fakeGhost(declared),
      getOneshotModelSelection: () => ({ agentKind: 'claude-code' as const, model: 'claude-sonnet' }),
      oneshotText,
    });
    await noProvider.slot.handleModelRequest('art', ONESHOT);
    expect(oneshotText).toHaveBeenLastCalledWith(
      expect.objectContaining({
        route: { kind: 'catalog', agentKind: 'claude-code', model: 'claude-sonnet' },
      }),
    );

    // ③ 未选模型 + 声明可解析:走声明路由。
    const declaredOnly = makeSlot({
      getGhost: () => fakeGhost(declared),
      getOneshotModelSelection: () => null,
      resolveOneshotModel,
      oneshotText,
    });
    await declaredOnly.slot.handleModelRequest('art', ONESHOT);
    expect(resolveOneshotModel).toHaveBeenCalledWith('codex/gpt-5.5');
    expect(oneshotText).toHaveBeenLastCalledWith(
      expect.objectContaining({
        route: { kind: 'catalog', providerId: 'xd', agentKind: 'codex', model: 'codex/gpt-5.5' },
      }),
    );

    // ④ 未选模型 + 声明解析不到(目录没有/已停用):按未声明,跟随系统辅助模型链。
    const unresolved = makeSlot({
      getGhost: () => fakeGhost(declared),
      getOneshotModelSelection: () => null,
      resolveOneshotModel: () => null,
      oneshotText,
    });
    await unresolved.slot.handleModelRequest('art', ONESHOT);
    expect(oneshotText.mock.lastCall?.[0]?.route).toBeUndefined();

    // ⑤ 未选模型无声明:route 缺省,跟随系统辅助模型链。
    const plain = makeSlot({
      getGhost: () => fakeGhost({ model: { text: ['oneshot'] } }),
      getOneshotModelSelection: () => null,
      oneshotText,
    });
    await plain.slot.handleModelRequest('art', ONESHOT);
    expect(oneshotText.mock.lastCall?.[0]?.route).toBeUndefined();
  });

  it('无官方网关仍使用用户选择:改回跟随默认后下一单即走系统辅助模型链', async () => {
    const oneshotText = vi.fn(async (_params: { route?: unknown }) => ({ ok: true as const, text: 'ok' }));
    let selection: { providerId: string; agentKind: 'codex'; model: string } | null = {
      providerId: 'openai', agentKind: 'codex', model: 'gpt-5.5',
    };
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ model: { text: ['oneshot'] } }),
      getOneshotModelSelection: () => selection,
      oneshotText,
      isModelAccessReady: () => false,
      isModelAccessTransientlyUnavailable: () => false,
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({ ok: true, text: 'ok' });
    expect(oneshotText.mock.lastCall?.[0]?.route).toMatchObject({
      providerId: 'openai', model: 'gpt-5.5',
    });
    selection = null;
    await slot.handleModelRequest('art', ONESHOT);
    expect(oneshotText.mock.lastCall?.[0]?.route).toBeUndefined();
  });

  it('链路失败三档映射:no_candidate → NO_CANDIDATE,timeout → TIMEOUT,failed → INTERNAL', async () => {
    for (const [reason, errorCode] of [
      ['no_candidate', 'NO_CANDIDATE'],
      ['timeout', 'TIMEOUT'],
      ['failed', 'INTERNAL'],
    ] as const) {
      const { slot } = withText({
        oneshotText: vi.fn(async () => ({ ok: false as const, reason, message: '不行' })),
      });
      expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({
        ok: false,
        errorCode,
        message: '不行',
      });
    }
  });

  // #7730 review:插件级的模型服务门禁拿掉后,首次登录凭证还在下发、或同步暂时失败
  // (同账号可重试)时,插件会在 key 写入前打到链上无候选。这是马上会好的临时状态,
  // 不能报 NO_CANDIDATE(手册要求插件对它不重试、直接让用户去登录)。
  it.each([
    [false, false, 'NO_CANDIDATE'],
    [false, true, 'INTERNAL'],
    [true, true, 'NO_CANDIDATE'],
  ] as const)('链上无候选、模型服务就绪=%s、凭证暂时不可用=%s → %s', async (ready, transient, errorCode) => {
    const { slot } = withText({
      oneshotText: vi.fn(async () => ({ ok: false as const, reason: 'no_candidate' as const, message: '不行' })),
      isModelAccessReady: () => ready,
      isModelAccessTransientlyUnavailable: () => transient,
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({ ok: false, errorCode });
  });

  // #7730 review:oneshot 快照了缺 key 的状态回 no_candidate,CredentialsSync 在 promise
  // 续体之前写好 key。事后看已就绪,但这单仍是临时失败,不能报终态 NO_CANDIDATE。
  it('链上无候选时凭证在 await 期间写入 → 仍回 INTERNAL', async () => {
    let provisioning = true;
    const { slot } = withText({
      oneshotText: vi.fn(async () => {
        provisioning = false;
        return { ok: false as const, reason: 'no_candidate' as const, message: '不行' };
      }),
      isModelAccessReady: () => !provisioning,
      isModelAccessTransientlyUnavailable: () => provisioning,
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
  });

  // #7730 review:插件钉在停用的非 Cindy 供应商上,requestUtilityText 对显式选择 fail closed、
  // 不回落 Cindy;凭证下发窗口救不回这条路由,不能改报临时失败。钉在 xd 上则仍是临时口径。
  it.each([
    ['byo', 'NO_CANDIDATE'],
    ['xd', 'INTERNAL'],
  ] as const)('凭证暂时不可用时钉在 %s 上链上无候选 → %s', async (providerId, errorCode) => {
    const { slot } = withText({
      oneshotText: vi.fn(async () => ({ ok: false as const, reason: 'no_candidate' as const, message: '不行' })),
      getOneshotModelSelection: () => ({ providerId, agentKind: 'codex' as const, model: 'm' }),
      isModelAccessReady: () => false,
      isModelAccessTransientlyUnavailable: () => true,
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({ ok: false, errorCode });
  });

  // #11001 review:handleModelRequest 必须按执行层推断的供应商分类,不能将缺 key 的
  // 自配路线误报为等待 Cindy。现有用例只覆盖显式 providerId;最小输入是仅 agent/model
  // 的固定选择 + no_candidate + Cindy 凭证下发中。unit,不出网。
  it.each([
    ['byo', 'NO_CANDIDATE'],
    ['xd', 'INTERNAL'],
    [undefined, 'NO_CANDIDATE'],
  ] as const)('缺供应商的固定路线实际解析为 %s 时无候选 → %s', async (providerId, errorCode) => {
    const oneshotText = vi.fn(async () => ({
      ok: false as const, reason: 'no_candidate' as const, message: '不行', providerId,
    }));
    const { slot } = withText({
      oneshotText,
      getOneshotModelSelection: () => ({ agentKind: 'codex' as const, model: 'm' }),
      isModelAccessReady: () => false,
      isModelAccessTransientlyUnavailable: () => true,
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({ ok: false, errorCode });
    expect(oneshotText).toHaveBeenCalledWith(expect.objectContaining({
      route: { kind: 'catalog', agentKind: 'codex', model: 'm' },
    }));
  });

  it('expectJson:剥围栏后可解析 → 返回清洗后的 JSON 文本;不可解析 → BAD_MODEL_OUTPUT', async () => {
    const good = withText({
      oneshotText: vi.fn(async () => ({
        ok: true as const,
        text: '```json\n{"a":1}\n```',
      })),
    });
    expect(await good.slot.handleModelRequest('art', { ...ONESHOT, expectJson: true })).toMatchObject(
      { ok: true, text: '{"a":1}' },
    );
    const bad = withText({
      oneshotText: vi.fn(async () => ({ ok: true as const, text: '这不是 JSON' })),
    });
    expect(await bad.slot.handleModelRequest('art', { ...ONESHOT, expectJson: true })).toMatchObject(
      { ok: false, errorCode: 'BAD_MODEL_OUTPUT' },
    );
  });

  it('expectJson 时提示里追加 JSON 要求(确定性拼接,不甩给链路)', async () => {
    const oneshotText = vi.fn(async (_params: { prompt: string; maxTokens: number; timeoutMs: number }) => ({
      ok: true as const,
      text: '{}',
    }));
    const { slot } = withText({ oneshotText });
    await slot.handleModelRequest('art', { ...ONESHOT, expectJson: true });
    expect(oneshotText.mock.calls[0]?.[0]?.prompt).toContain('只输出 JSON');
  });

  it('在途并发闸与媒体代办共用:达到上限即 RATE_LIMITED', async () => {
    let release: (() => void) | null = null;
    const oneshotText = vi.fn(
      () =>
        new Promise<{ ok: true; text: string }>((resolve) => {
          release = () => resolve({ ok: true, text: 'ok' });
        }),
    );
    const { slot } = withText({ oneshotText, getInflightLimit: () => 1 });
    const first = slot.handleModelRequest('art', ONESHOT);
    await Promise.resolve();
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({
      ok: false,
      errorCode: 'RATE_LIMITED',
    });
    release!();
    expect(await first).toMatchObject({ ok: true });
  });

  it('注入实现抛错 → 折叠为 INTERNAL,不向沙箱穿透异常', async () => {
    const { slot } = withText({
      oneshotText: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    expect(await slot.handleModelRequest('art', ONESHOT)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });
});

/**
 * 更新重启前的阻断探针要问「Cindy slot 现在有没有在干活」。两半状态各自独立记账
 * (异步 jobs / 同步 inflight),只查一半就会漏一半 —— 而漏掉的后果是 forceQuit()
 * 连 Ghost Node runtime 一起销毁,正在生成的付费结果直接丢掉。
 */
describe('anyInflightWork（更新重启阻断探针）', () => {
  it('空闲时为 false', () => {
    const { slot } = makeSlot();
    expect(slot.anyInflightWork()).toBe(false);
  });

  it('同步代办在途期间为 true，结算后回到 false', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { slot } = makeSlot({
      generateImage: vi.fn(async () => {
        // 请求已计入 inflight、但还没结算的那一刻。
        expect(slot.anyInflightWork()).toBe(true);
        expect(slot.hasInflightWorkFor('art')).toBe(true);
        expect(slot.hasInflightWorkFor('other')).toBe(false);
        await gate;
        return { buffer: new Uint8Array([1]), mimeType: 'image/png' };
      }),
    } as unknown as Partial<CindySlotDeps>);

    const pending = slot.handleModelRequest('art', REQ);
    release();
    await pending;
    expect(slot.anyInflightWork()).toBe(false);
  });

  // 寄存 / 撤回寄存在进入代办链之前就 return 了，走不到 inflight 记账；被打断会卡在
  // blob 落盘与账本挂引用之间，所以单独记 mediaOps。
  it('寄存在途期间为 true，结算后回到 false', async () => {
    const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let seenDuring: boolean | null = null;
    const { slot } = makeSlot({
      depositMedia: vi.fn(async () => {
        seenDuring = slot.anyInflightWork();
        expect(slot.hasInflightWorkFor('art')).toBe(true);
        expect(slot.hasInflightWorkFor('other')).toBe(false);
        await gate;
        return { hash: 'a'.repeat(64), bytes: PNG_BYTES.length, usedBytes: 10, quotaBytes: 100 };
      }),
    } as unknown as Partial<CindySlotDeps>);

    const pending = slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'deposit_media',
      data: Buffer.from(PNG_BYTES).toString('base64'),
    });
    release();
    await pending;
    expect(seenDuring).toBe(true);
    expect(slot.anyInflightWork()).toBe(false);
  });

  it('寄存抛错也会释放在途计数（finally）', async () => {
    const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    const { slot } = makeSlot({
      depositMedia: vi.fn(async () => { throw new Error('disk is full'); }),
    } as unknown as Partial<CindySlotDeps>);

    const r = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'deposit_media',
      data: Buffer.from(PNG_BYTES).toString('base64'),
    });
    expect(r).toMatchObject({ ok: false });
    // 计数泄漏会让重启入口从此永久卡在「有任务在跑」。
    expect(slot.anyInflightWork()).toBe(false);
  });

  // 异步提交只对视频类开放（图像代办秒级完成，走同步等待）。
  it('异步视频代办（mode:submit）受理后为 true', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { slot } = makeSlot({
      generateVideo: vi.fn(async () => {
        await gate;
        return {
          buffer: new Uint8Array([1]),
          mimeType: 'video/mp4',
          videoParams: { durationSeconds: 4, resolution: '720p', ratio: '16:9', fps: 24 },
        };
      }),
    } as unknown as Partial<CindySlotDeps>);

    const res = await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'gen_video',
      prompt: '一只猫奔跑',
      mode: 'submit',
    });
    expect(res).toMatchObject({ ok: true, status: 'running' });
    // 受理即返回，job 仍在途 —— 此时没有任何 turn 级信号还亮着。
    expect(slot.anyInflightWork()).toBe(true);
    expect(slot.hasInflightWorkFor('art')).toBe(true);
    expect(slot.hasInflightWorkFor('other')).toBe(false);
    release();
  });
});

describe('文本转向量(embed_text)', () => {
  const EMBED = { type: 'cindy-request', kind: 'embed_text', texts: ['一段内容'] };
  /** 4 维假向量:维度只需要"可辨认",不必真跑模型。 */
  const fakeVec = (seed: number): number[] => [seed, seed + 0.1, seed + 0.2, seed + 0.3];
  const withEmbed = (deps: Partial<CindySlotDeps> = {}) =>
    makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      getEmbedConfig: vi.fn(() => ({
        models: [
          { id: 'voyage/voyage-4', label: 'Voyage 4' },
          { id: 'voyage/voyage-4-large', label: 'Voyage 4 Large' },
          { id: 'text-embedding-3-small', label: 'OpenAI Embedding 3 Small' },
        ],
        defaults: {
          standard: 'voyage/voyage-4',
          draft: 'text-embedding-3-small',
          best: 'voyage/voyage-4-large',
        },
      })),
      embedText: vi.fn(async ({ texts }: { texts: string[] }) => ({
        embeddings: texts.map((_t, i) => fakeVec(i)),
        modelUsed: 'voyage/voyage-4',
      })),
      ...deps,
    } as unknown as Partial<CindySlotDeps>);

  it('未声明 embed.text → PERMISSION_DENIED,不触发通道', async () => {
    const embedText = vi.fn();
    const { slot } = makeSlot({ embedText } as unknown as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', EMBED);
    expect(r).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(embedText).not.toHaveBeenCalled();
  });

  it('happy path:向量等长递回,并带 model / dim / modelLabel', async () => {
    const { slot } = withEmbed();
    const r = await slot.handleModelRequest('art', {
      ...EMBED,
      texts: ['第一段', '第二段'],
    });
    expect(r).toMatchObject({
      ok: true,
      model: 'voyage/voyage-4',
      modelLabel: 'Voyage 4',
      dim: 4,
    });
    // dim 与 model 是调方判断"存量向量还能不能用"的唯一依据,必须逐次交付。
    expect((r as { embeddings: number[][] }).embeddings).toHaveLength(2);
  });

  /**
   * 手册要求把回执里的 model 存下、检索时原样回传,而 model 参数要过主机白名单。
   * 上游解析出带版本号的实际型号(不在目录里)时,若把它当 model 回给插件,
   * "入库成功 → 按回执检索"这条主路径就确定性地撞 INVALID_PARAMS
   * (PR #1707 review 第十一轮)。别名负责可回放,upstreamModel 负责可观测。
   */
  it('上游回带版本号的型号 → model 仍是白名单别名,实际型号进 upstreamModel', async () => {
    const embedText = vi.fn(async () => ({
      embeddings: [fakeVec(1)],
      modelUsed: 'voyage/voyage-4-20250101',
    }));
    const { slot } = withEmbed({ embedText } as unknown as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', EMBED);

    expect(r).toMatchObject({
      ok: true,
      model: 'voyage/voyage-4',
      upstreamModel: 'voyage/voyage-4-20250101',
    });
    // 回执里的 model 必须能原样再走一遍白名单(不然手册那条检索示例是死的)
    const replay = await slot.handleModelRequest('art', {
      ...EMBED,
      model: (r as { model: string }).model,
    });
    expect(replay).toMatchObject({ ok: true });
  });

  it('上游型号与别名相同 → 不带 upstreamModel(不给调方多余的比对项)', async () => {
    const { slot } = withEmbed();
    const r = await slot.handleModelRequest('art', EMBED);
    expect(r).toMatchObject({ ok: true, model: 'voyage/voyage-4' });
    expect(r).not.toHaveProperty('upstreamModel');
  });

  it('载荷校验:空数组 / 非字符串 / 超条数 / 单条超长 / 总量超限 → INVALID_PARAMS', async () => {
    const { slot } = withEmbed();
    for (const texts of [[], [''], [123], Array.from({ length: 33 }, () => 'x')]) {
      expect(await slot.handleModelRequest('art', { ...EMBED, texts })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });
    }
    expect(
      await slot.handleModelRequest('art', { ...EMBED, texts: ['x'.repeat(8193)] }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    // 32 条 × 4096 = 131072 字符:每条都合法,合计超出单批预算。
    expect(
      await slot.handleModelRequest('art', {
        ...EMBED,
        texts: Array.from({ length: 32 }, () => 'x'.repeat(4096)),
      }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });

  it('inputType / dimensions 值域校验,合法值原样下传', async () => {
    const embedText = vi.fn(async () => ({ embeddings: [fakeVec(1)], modelUsed: 'voyage/voyage-4' }));
    const { slot } = withEmbed({ embedText } as unknown as Partial<CindySlotDeps>);
    expect(
      await slot.handleModelRequest('art', { ...EMBED, inputType: 'passage' }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(
      await slot.handleModelRequest('art', { ...EMBED, dimensions: 0 }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(
      await slot.handleModelRequest('art', { ...EMBED, dimensions: 99999 }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(embedText).not.toHaveBeenCalled();

    await slot.handleModelRequest('art', { ...EMBED, inputType: 'query', dimensions: 512 });
    expect(embedText).toHaveBeenCalledWith(
      expect.objectContaining({ inputType: 'query', dimensions: 512 }),
    );
  });

  it('选型:tier 档位 / 显式 model,白名单外明拒', async () => {
    const embedText = vi.fn(async () => ({ embeddings: [fakeVec(1)], modelUsed: 'x' }));
    const { slot } = withEmbed({ embedText } as unknown as Partial<CindySlotDeps>);
    await slot.handleModelRequest('art', { ...EMBED, tier: 'draft' });
    expect(embedText).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'text-embedding-3-small' }),
    );
    await slot.handleModelRequest('art', { ...EMBED, model: 'voyage/voyage-4-large' });
    expect(embedText).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'voyage/voyage-4-large' }),
    );
    expect(
      await slot.handleModelRequest('art', { ...EMBED, model: 'not-in-catalog' }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

  });

  it('目录无可用向量型号 → NO_CANDIDATE,不出网', async () => {
    const embedText = vi.fn();
    const { slot } = withEmbed({
      getEmbedConfig: vi.fn(() => ({ models: [], defaults: null })),
      embedText,
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({
      ok: false,
      errorCode: 'NO_CANDIDATE',
    });
    expect(embedText).not.toHaveBeenCalled();
  });

  // #7730 review:向量目录来自网关,凭证还在下发或同步暂时失败时目录为空、执行层
  // 报 AUTH_FAILED,都是马上会好的临时状态,不能报 NO_CANDIDATE。
  it.each([
    ['目录为空', { getEmbedConfig: vi.fn(() => ({ models: [], defaults: null })) }],
    [
      '执行层 AUTH_FAILED',
      {
        embedText: vi.fn(async () => {
          throw Object.assign(new Error('no key'), { code: 'AUTH_FAILED' });
        }),
      },
    ],
  ] as const)('%s + 凭证暂时不可用 → INTERNAL', async (_label, deps) => {
    const { slot } = withEmbed({
      ...deps,
      isModelAccessReady: () => false,
      isModelAccessTransientlyUnavailable: () => true,
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  it('执行层 AUTH_FAILED 时凭证在 await 期间写入 → 仍回 INTERNAL', async () => {
    let provisioning = true;
    const { slot } = withEmbed({
      embedText: vi.fn(async () => {
        provisioning = false;
        throw Object.assign(new Error('no key'), { code: 'AUTH_FAILED' });
      }),
      isModelAccessReady: () => !provisioning,
      isModelAccessTransientlyUnavailable: () => provisioning,
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  it('能力未接线(deps 缺 embedText / getEmbedConfig)→ 结构化拒绝,fail closed', async () => {
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      embedText: undefined,
      getEmbedConfig: undefined,
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  it('通道返回条数与请求不符 → 丢弃结果而不是错位交付', async () => {
    // 错位比缺失危险得多:调方按 index 对齐,配错的向量不报错,只让检索结果莫名其妙。
    const { slot } = withEmbed({
      embedText: vi.fn(async () => ({ embeddings: [fakeVec(1)], modelUsed: 'voyage/voyage-4' })),
    } as unknown as Partial<CindySlotDeps>);
    expect(
      await slot.handleModelRequest('art', { ...EMBED, texts: ['a', 'b', 'c'] }),
    ).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
  });

  it('通道抛错被兜住(永不 reject),且在途计数归零', async () => {
    const { slot } = withEmbed({
      embedText: vi.fn(async () => {
        throw new Error('gateway 500');
      }),
    } as unknown as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', EMBED);
    expect(r).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(slot.anyInflightWork()).toBe(false);
  });
});

describe('文本转向量 · 上下文化(documents)', () => {
  const fakeVec = (seed: number): number[] => [seed, seed + 0.1, seed + 0.2, seed + 0.3];
  const CTX_MODEL = 'voyage/voyage-context-4';
  const DOCS = [['一篇的 chunk1', '一篇的 chunk2', '一篇的 chunk3'], ['二篇只有一块']];
  const REQ = {
    type: 'cindy-request',
    kind: 'embed_text',
    model: CTX_MODEL,
    documents: DOCS,
    inputType: 'document',
  };
  /** 按请求分组同形地造假结果(默认 happy path)。 */
  const echoShape = vi.fn(async ({ documents }: { documents: string[][] }) => ({
    embeddings: documents.map((doc, d) => doc.map((_c, i) => fakeVec(d * 10 + i))),
    modelUsed: CTX_MODEL,
  }));
  const withCtx = (deps: Partial<CindySlotDeps> = {}) =>
    makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      getEmbedConfig: vi.fn(() => ({
        models: [
          { id: 'voyage/voyage-4', label: 'Voyage 4' },
          { id: CTX_MODEL, label: 'Voyage Context 4' },
        ],
        defaults: { standard: 'voyage/voyage-4', draft: 'voyage/voyage-4', best: CTX_MODEL },
      })),
      embedText: vi.fn(async ({ texts }: { texts: string[] }) => ({
        embeddings: texts.map((_t, i) => fakeVec(i)),
        modelUsed: 'voyage/voyage-4',
      })),
      embedDocuments: echoShape,
      ...deps,
    } as unknown as Partial<CindySlotDeps>);

  it('happy path:回 documentEmbeddings(三层),不回 embeddings', async () => {
    const { slot } = withCtx();
    const r = (await slot.handleModelRequest('art', REQ)) as {
      ok: boolean;
      documentEmbeddings?: number[][][];
      embeddings?: number[][];
      dim?: number;
      modelLabel?: string;
    };
    expect(r.ok).toBe(true);
    expect(r.documentEmbeddings?.map((d) => d.length)).toEqual([3, 1]);
    expect(r.embeddings).toBeUndefined();
    expect(r.dim).toBe(4);
    expect(r.modelLabel).toBe('Voyage Context 4');
  });

  it('上下文化路径同样回可回放的别名(带版本号的进 upstreamModel)', async () => {
    const embedDocuments = vi.fn(async ({ documents }: { documents: string[][] }) => ({
      embeddings: documents.map((doc, d) => doc.map((_c, i) => fakeVec(d * 10 + i))),
      modelUsed: `${CTX_MODEL}-20250101`,
    }));
    const { slot } = withCtx({ embedDocuments } as unknown as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', REQ);
    expect(r).toMatchObject({
      ok: true,
      model: CTX_MODEL,
      upstreamModel: `${CTX_MODEL}-20250101`,
    });
  });

  it('texts 与 documents 同时传 → INVALID_PARAMS,不出网(意图不明不猜)', async () => {
    const embedDocuments = vi.fn();
    const embedText = vi.fn();
    const { slot } = withCtx({ embedDocuments, embedText } as unknown as Partial<CindySlotDeps>);
    expect(
      await slot.handleModelRequest('art', { ...REQ, texts: ['x'] }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(embedDocuments).not.toHaveBeenCalled();
    expect(embedText).not.toHaveBeenCalled();
  });

  it('不支持上下文化的型号收到 documents → 出网前明拒', async () => {
    // 关键:不能让它降级成逐块独立嵌 —— 那样调方以为拿到了 chunk 上下文,
    // 实际没有,质量损失完全不可见。
    const embedDocuments = vi.fn();
    const { slot } = withCtx({ embedDocuments } as unknown as Partial<CindySlotDeps>);
    const r = await slot.handleModelRequest('art', { ...REQ, model: 'voyage/voyage-4' });
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect((r as { message: string }).message).toContain('上下文化');
    expect(embedDocuments).not.toHaveBeenCalled();
  });

  it('documents 载荷校验:空数组 / 空文档 / 非字符串 chunk → INVALID_PARAMS', async () => {
    const { slot } = withCtx();
    for (const documents of [[], [[]], [['ok'], []], [[123]], ['not-an-array']]) {
      expect(
        await slot.handleModelRequest('art', { ...REQ, documents }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    }
  });

  it('预算按 chunk 总数计:33 个 chunk 分两篇也超限', async () => {
    const { slot } = withCtx();
    const documents = [
      Array.from({ length: 20 }, () => 'x'),
      Array.from({ length: 13 }, () => 'y'),
    ];
    const r = await slot.handleModelRequest('art', { ...REQ, documents });
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect((r as { message: string }).message).toContain('chunk');
  });

  it('返回分组与请求不同形 → 丢弃结果(chunk 归错文档不报错,只让检索莫名其妙)', async () => {
    const { slot } = withCtx({
      embedDocuments: vi.fn(async () => ({
        embeddings: [[fakeVec(1), fakeVec(2)], [fakeVec(3)]], // 首篇少一个 chunk
        modelUsed: CTX_MODEL,
      })),
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  it('上下文化未接线(deps 缺 embedDocuments)→ 结构化拒绝,而非退回逐条路径', async () => {
    const embedText = vi.fn();
    const { slot } = withCtx({
      embedDocuments: undefined,
      embedText,
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', REQ)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
    expect(embedText).not.toHaveBeenCalled();
  });
});

/**
 * embed_text 的失败面与时间预算(PR #1707 review)。
 *
 * 两条都不是"崩没崩"的问题,而是"插件能不能判断下一步该干什么":
 *   - 执行层的结构化 code 被一律压成 INTERNAL,则"改参数"与"退避重试"在协议上
 *     长得一样,插件只能瞎猜;
 *   - 不给时间预算,网关连上却不返数据时 await 永不落地,该意识的在途额度被永久
 *     占掉一格,配了并发上限的插件从此单单被拒。
 */
describe('文本转向量(embed_text)· 失败码与时间预算', () => {
  const EMBED = { type: 'cindy-request', kind: 'embed_text', texts: ['一段内容'] };
  const embedCfg = () => ({
    models: [{ id: 'voyage/voyage-4', label: 'Voyage 4' }],
    defaults: {
      standard: 'voyage/voyage-4',
      draft: 'voyage/voyage-4',
      best: 'voyage/voyage-4',
    },
  });
  /** 让注入的执行实现抛某个 EmbeddingError 形状(鸭子判型只看 .code)。 */
  const throwingSlot = (code: string | undefined) =>
    makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      getEmbedConfig: vi.fn(embedCfg),
      embedText: vi.fn(async () => {
        const err = new Error(`upstream said no (${String(code)})`) as Error & { code?: string };
        if (code !== undefined) err.code = code;
        throw err;
      }),
    } as unknown as Partial<CindySlotDeps>);

  it.each([
    ['INVALID_MODEL', 'INVALID_PARAMS'],
    ['RATE_LIMITED', 'RATE_LIMITED'],
    ['TIMEOUT', 'TIMEOUT'],
    ['AUTH_FAILED', 'NO_CANDIDATE'],
    // 用户在设置里停用了供应商/型号 —— 主机没得选,与"目录里没有可用型号"同一
    // 语义面。FORGE_GUIDE 明确承诺这种情况报 NO_CANDIDATE。
    ['DISABLED', 'NO_CANDIDATE'],
    ['NETWORK_ERROR', 'INTERNAL'],
    ['SERVER_ERROR', 'INTERNAL'],
  ])('执行层 %s → 协议 %s', async (upstream, expected) => {
    const { slot } = throwingSlot(upstream);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({
      ok: false,
      errorCode: expected,
    });
  });

  it.each([['ultra'], ['Best'], [123], [null]])(
    '非法档位 tier=%s → INVALID_PARAMS,不出网(静默降级会让向量落错模型空间)',
    async (tier) => {
      const embedText = vi.fn();
      const { slot } = makeSlot({
        getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
        getEmbedConfig: vi.fn(embedCfg),
        embedText,
      } as unknown as Partial<CindySlotDeps>);
      expect(await slot.handleModelRequest('art', { ...EMBED, tier })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });
      expect(embedText).not.toHaveBeenCalled();
    },
  );

  it('合法档位照常生效(明拒不能顺手把三个档位一起拒掉)', async () => {
    const embedText = vi.fn(async (_p: { model: string }) => ({
      embeddings: [[1]],
      modelUsed: 'x',
    }));
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      getEmbedConfig: vi.fn(() => ({
        models: [
          { id: 'voyage/voyage-4', label: 'Voyage 4' },
          { id: 'voyage/voyage-4-large', label: 'Voyage 4 Large' },
        ],
        defaults: {
          standard: 'voyage/voyage-4',
          draft: 'voyage/voyage-4',
          best: 'voyage/voyage-4-large',
        },
      })),
      embedText,
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', { ...EMBED, tier: 'best' })).toMatchObject({
      ok: true,
    });
    expect(embedText.mock.calls[0][0]).toMatchObject({ model: 'voyage/voyage-4-large' });
  });

  it('不带 code 的普通异常仍是 INTERNAL(鸭子判型不能把任何 Error 都当结构化失败)', async () => {
    const { slot } = throwingSlot(undefined);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  it('失败后在途额度必须归还:同一插件下一单不会被并发上限拒掉', async () => {
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      getEmbedConfig: vi.fn(embedCfg),
      getInflightLimit: () => 1,
      embedText: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'SERVER_ERROR' }))
        .mockResolvedValueOnce({ embeddings: [[1, 2, 3]], modelUsed: 'voyage/voyage-4' }),
    } as unknown as Partial<CindySlotDeps>);
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({ ok: false });
    // 额度没归还的实现在这里会回 RATE_LIMITED 而不是成功。
    expect(await slot.handleModelRequest('art', EMBED)).toMatchObject({ ok: true });
  });

  it('两条路径都把时间预算递给执行层(缺了就等于没有超时)', async () => {
    const embedText = vi.fn(async (_p: { timeoutMs?: number }) => ({
      embeddings: [[1]],
      modelUsed: 'voyage/voyage-4',
    }));
    const embedDocuments = vi.fn(async (_p: { timeoutMs?: number }) => ({
      embeddings: [[[1]]],
      modelUsed: 'voyage/voyage-context-4',
    }));
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ model: { embed: ['text'] } }),
      getEmbedConfig: vi.fn(() => ({
        models: [
          { id: 'voyage/voyage-4', label: 'Voyage 4' },
          { id: 'voyage/voyage-context-4', label: 'Voyage Context 4' },
        ],
        defaults: {
          standard: 'voyage/voyage-4',
          draft: 'voyage/voyage-4',
          best: 'voyage/voyage-4',
        },
      })),
      embedText,
      embedDocuments,
    } as unknown as Partial<CindySlotDeps>);
    await slot.handleModelRequest('art', EMBED);
    await slot.handleModelRequest('art', {
      type: 'cindy-request',
      kind: 'embed_text',
      model: 'voyage/voyage-context-4',
      documents: [['chunk']],
    });
    expect(embedText.mock.calls[0][0]).toMatchObject({
      timeoutMs: GHOST_CINDY_EMBED_TIMEOUT_MS,
    });
    expect(embedDocuments.mock.calls[0][0]).toMatchObject({
      timeoutMs: GHOST_CINDY_EMBED_TIMEOUT_MS,
    });
  });
});

// Unit: new paid model requests must enforce the plugin declaration and the existing
// inflight limit. Legacy media/oneshot tests do not exercise the new kind dispatch.
it('requires declared model API and shares the existing inflight limit', async () => {
  const evaluate = vi.fn(async () => ({ ok: true, models: [{ id: 'example', provider_id: 'xd', name: 'Example' }] }));
  const denied = makeSlot({ evaluate, readEvaluationImage: async () => Buffer.alloc(0) });
  expect(await denied.slot.handleModelRequest('art', { kind: 'list_models', api: 'rerank' })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(evaluate).not.toHaveBeenCalled();
  const legacy = makeSlot({ evaluate, readEvaluationImage: async () => Buffer.alloc(0), getGhost: () => fakeGhost({ model: { image: ['generate'], models: ['rerank'] } }) });
  for (const request of [{ kind: 'list_models', api: 'rerank' }, { kind: 'rerank', query: 'q', documents: ['d'] }]) {
    expect(await legacy.slot.handleModelRequest('art', request)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  }
  expect(evaluate).not.toHaveBeenCalled();
  const allowed = makeSlot({ evaluate, readEvaluationImage: async () => Buffer.alloc(0), getGhost: () => ({ ...fakeGhost({ model: { models: ['rerank'] } }), approvedCindyModelActions: ['rerank'] }) });
  expect(await allowed.slot.handleModelRequest('art', { kind: 'list_models', api: 'rerank' })).toEqual({ ok: true, models: [{ model: 'example', providerId: 'xd', name: 'Example' }] });
  const busy = makeSlot({ evaluate, readEvaluationImage: async () => Buffer.alloc(0), getGhost: () => ({ ...fakeGhost({ model: { models: ['rerank'] } }), approvedCindyModelActions: ['rerank'] }), getInflightLimit: () => 0 });
  expect(await busy.slot.handleModelRequest('art', { kind: 'rerank', query: 'q', documents: ['d'] })).toMatchObject({ ok: false, errorCode: 'BUSY' });
  expect(evaluate).toHaveBeenCalledTimes(1);
});

describe('plugin direct media request', () => {
  const request = {
    kind: 'media_request',
    operation: 'image.generate',
    model: 'test-image',
    body: { prompt: 'a square' },
  };

  it('requires the recorded media-request permission before dispatch', async () => {
    const ghost = fakeGhost({ model: { models: ['media_request'] } });
    const dispatchMediaRequest = vi.fn(async () => ({
      ok: true as const, status: 200, contentType: 'application/json', body: '{}', encoding: 'utf8' as const,
    }));
    const { slot } = makeSlot({ getGhost: () => ghost, dispatchMediaRequest });
    expect(await slot.handleModelRequest('art', request)).toMatchObject({
      ok: false, errorCode: 'PERMISSION_DENIED',
    });
    expect(dispatchMediaRequest).not.toHaveBeenCalled();

    ghost.approvedCindyModelActions = ['media_request'];
    expect(await slot.handleModelRequest('art', request, 'media-source-session')).toMatchObject({ ok: true, status: 200 });
    expect(dispatchMediaRequest).toHaveBeenCalledTimes(1);
    expect(dispatchMediaRequest).toHaveBeenCalledWith(request, expect.objectContaining({
      instance: 'art', sessionId: 'media-source-session',
    }));
  });
});
