import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selectExecutableCoreMediaModels } from '../../cindy-brain/cindyMediaCatalog.js';

const serverApiFetchMock = vi.hoisted(() => vi.fn());
const getClientEndpointMock = vi.hoisted(() => vi.fn(() => 'https://model-access.example.com'));
const activeDataOwnerIdMock = vi.hoisted(() => vi.fn<() => string | null>(() => 'owner-a'));
const listSharedImageModelsMock = vi.hoisted(() => vi.fn(async () => []));
const readModelDisableOverridesMock = vi.hoisted(() => vi.fn());
const listProviderMediaModelsMock = vi.hoisted(() => vi.fn());
const isCatalogMediaModelVisibleMock = vi.hoisted(() =>
  vi.fn((_providerId: string, _modelId: string, _defaultEnabled?: boolean) => true),
);

vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: serverApiFetchMock,
  ServerApiError: class ServerApiError extends Error {
    constructor(
      readonly code: string,
      readonly statusCode: number,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: getClientEndpointMock,
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: activeDataOwnerIdMock,
  isOwnerBoundaryPending: () => false,
  ownerScopedPath: (...parts: string[]) => parts.join('/'),
}));
vi.mock('../../cindy-media/sharedImageCatalog.js', () => ({
  listSharedImageModels: listSharedImageModelsMock,
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: readModelDisableOverridesMock,
}));
vi.mock('../../cindy-media/providerMediaRuntime.js', () => ({
  listProviderMediaModels: listProviderMediaModelsMock,
}));
vi.mock('../../cindy-brain/mediaDisplayVisibility.js', () => ({
  isCatalogMediaModelVisible: isCatalogMediaModelVisibleMock,
}));

import {
  fetchMediaInvocationGuide,
  getExecutableMediaCapabilitiesSignature,
  isMediaModelExecutable,
  isMediaModelExecutableForLegacyInput,
  listAvailableMediaModels,
  listExecutableMediaModels,
  MediaGuideCompatibilityError,
  MediaModelCatalogError,
  reconcileExecutableMediaModelCache,
  resetExecutableMediaModelCache,
} from '../mediaModels.js';

const payload = {
  schemaVersion: 5 as const,
  accountTier: 'free' as const,
  models: [
    {
      id: 'image-without-guide',
      name: 'Image Without Guide',
      mode: 'image_generation',
      availability: 'available' as const,
      currency: 'CNY' as const,
      agents: [],
      modalities: { input: ['text'], output: ['image'] },
    },
    {
      id: 'image-with-guide',
      name: 'Image With Guide',
      mode: 'image_generation',
      availability: 'available' as const,
      currency: 'CNY' as const,
      agents: [],
      modalities: { input: ['text', 'image'], output: ['image'] },
    },
    {
      id: 'video-without-guide',
      name: 'Video Without Guide',
      mode: 'video_generation',
      availability: 'available' as const,
      currency: 'CNY' as const,
      agents: [],
      modalities: { input: ['text', 'image'], output: ['video'] },
    },
    {
      id: 'guide-only-chat',
      name: 'Guide Only Chat',
      mode: 'chat',
      availability: 'available' as const,
      currency: 'CNY' as const,
      contextWindow: 200_000,
      agents: ['codex' as const],
      perAgent: {
        codex: { wireProtocol: 'openai-responses' as const },
      },
    },
  ],
};

describe('listAvailableMediaModels', () => {
  beforeEach(() => {
    resetExecutableMediaModelCache();
    serverApiFetchMock.mockReset().mockResolvedValue(payload);
    getClientEndpointMock.mockReset().mockReturnValue('https://model-access.example.com');
    activeDataOwnerIdMock.mockReset().mockReturnValue('owner-a');
    listSharedImageModelsMock.mockReset().mockResolvedValue([]);
    readModelDisableOverridesMock.mockReset().mockReturnValue({});
    listProviderMediaModelsMock.mockReset().mockReturnValue([]);
    isCatalogMediaModelVisibleMock.mockReset().mockReturnValue(true);
  });

  it.each([false, true])('keeps same-ID image/video through listing and plugin selection (skipGateway=%s)', async skipGateway => {
    const image = { id: 'shared', name: 'Image', providerId: 'relay', mode: 'image_generation',
      guideDriven: true, sourceAgent: 'pi', sourceAgents: ['pi'],
      modalities: { input: ['text'], output: ['image'] } };
    const video = { ...image, name: 'Video', mode: 'video_generation',
      sourceAgent: 'claude-code', sourceAgents: ['claude-code'],
      modalities: { input: ['text'], output: ['video'] } };
    listProviderMediaModelsMock.mockReturnValue([image, video]);
    serverApiFetchMock.mockResolvedValue({ ...payload, models: [] });

    const available = await listAvailableMediaModels();
    expect(available.filter(model => model.providerId === 'relay')).toMatchObject([image, video]);
    const executable = await listExecutableMediaModels([], { skipGateway });
    expect(executable.models).toMatchObject([image, video]);
    expect(selectExecutableCoreMediaModels([...executable.models, video], 'video')).toMatchObject([video]);
    expect(selectExecutableCoreMediaModels(executable.models, 'image')).toMatchObject([image]);
  });

  it('lists custom declarations and exact source choices without reading Guides', async () => {
    listProviderMediaModelsMock.mockReturnValue([{ id: 'unknown', name: 'Private', providerId: 'relay', mode: 'image_generation',
      guideDriven: true, sourceAgents: ['codex', 'pi'], modalities: { input: ['text'], output: ['image'] } }]);
    const result = await listExecutableMediaModels(['image.generate'], { skipGateway: true });
    expect(result.models).toMatchObject([{ id: 'unknown', providerId: 'relay', guideDriven: true, sourceAgents: ['codex', 'pi'] }]);
    expect(serverApiFetchMock).not.toHaveBeenCalled();
  });

  it('preserves the optional summary through media parsing and provider projection', async () => {
    const displayPricing = { items: [{ label: 'Output', price: 0.3, unit: 'image', quantity: 1 }],
      summary: { input: [{ price: 0.02, unit: 'image', quantity: 1, component: 'image' }], output: [{ price: 0.3, unit: 'image', quantity: 1, component: 'image' }] } };
    serverApiFetchMock.mockResolvedValue({ ...payload, models: [{ ...payload.models[0], displayPricing, costDiscount: 0.2 }] });
    await expect(listAvailableMediaModels()).resolves.toMatchObject([{ displayPricing, costDiscount: 0.2, currency: 'CNY', providerId: 'xd' }]);
  });

  it('requests provider sources for the exact capability before returning their default', async () => {
    listProviderMediaModelsMock.mockReturnValue([{ id: 'private-image', name: 'Image input', providerId: 'relay',
      mode: 'image_generation', guideDriven: true, sourceAgent: 'codex', sourceAgents: ['codex'],
      modalities: { input: ['text', 'image'], output: ['image'] } }]);
    await expect(listAvailableMediaModels('image.edit', { skipGateway: true })).resolves.toMatchObject([
      { providerId: 'relay', sourceAgent: 'codex', sourceAgents: ['codex'] },
    ]);
    expect(listProviderMediaModelsMock).toHaveBeenCalledExactlyOnceWith(['image.edit']);
  });

  it('discovers a common source when executable listing requires generation and editing together', async () => {
    listProviderMediaModelsMock.mockReturnValue([{ id: 'private-image', name: 'Image input', providerId: 'relay',
      mode: 'image_generation', guideDriven: true, sourceAgent: 'codex', sourceAgents: ['codex'],
      modalities: { input: ['text', 'image'], output: ['image'] } }]);
    const result = await listExecutableMediaModels(['image.generate', 'image.edit'], { skipGateway: true });
    expect(result.models).toMatchObject([{ sourceAgent: 'codex', sourceAgents: ['codex'] }]);
    expect(listProviderMediaModelsMock).toHaveBeenCalledExactlyOnceWith(['image.generate', 'image.edit']);
  });

  it('不带操作筛选时按 Gateway mode 返回图片/视频模型', async () => {
    await expect(listAvailableMediaModels()).resolves.toMatchObject([
      { id: 'image-without-guide' },
      { id: 'image-with-guide' },
      { id: 'video-without-guide' },
    ]);
  });

  it('带操作筛选时按 Gateway modalities 判断模型能力', async () => {
    await expect(listAvailableMediaModels('image.generate')).resolves.toMatchObject([
      { id: 'image-without-guide', modalities: { input: ['text'], output: ['image'] } },
      {
        id: 'image-with-guide',
        modalities: { input: ['text', 'image'], output: ['image'] },
      },
    ]);
    await expect(listAvailableMediaModels('image.edit')).resolves.toMatchObject([
      {
        id: 'image-with-guide',
        modalities: { input: ['text', 'image'], output: ['image'] },
      },
    ]);
  });

  it('同名媒体模型按 providerId 保留为两个可选来源', async () => {
    listProviderMediaModelsMock.mockReturnValue([
      {
        id: 'image-with-guide',
        name: 'Provider Image',
        providerId: 'openai',
        mode: 'image_generation',
        modalities: { input: ['text', 'image'], output: ['image'] },
      },
    ]);

    const models = await listAvailableMediaModels('image.generate');

    expect(models.filter((model) => model.id === 'image-with-guide')).toMatchObject([
      { id: 'image-with-guide', providerId: 'xd' },
      { id: 'image-with-guide', providerId: 'openai' },
    ]);
  });

  it('xAI provider 图片模型在媒体目录中保留来源身份', async () => {
    listProviderMediaModelsMock.mockReturnValue([
      {
        id: 'xai/grok-imagine-image',
        name: 'Grok Imagine Image',
        providerId: 'xai',
        mode: 'image_generation',
        modalities: { input: ['text', 'image'], output: ['image'] },
      },
    ]);

    await expect(listAvailableMediaModels('image.edit')).resolves.toContainEqual(
      expect.objectContaining({ id: 'xai/grok-imagine-image', providerId: 'xai' }),
    );
  });

  it('Gateway 图像型号尊重设置页显示开关', async () => {
    isCatalogMediaModelVisibleMock.mockImplementation(
      (_providerId: string, modelId: string, _defaultEnabled?: boolean) =>
        modelId !== 'image-without-guide',
    );
    await expect(listAvailableMediaModels('image.generate')).resolves.toMatchObject([
      { id: 'image-with-guide' },
    ]);
  });

  it('叠加客户端现有 XD provider/model 停用准入', async () => {
    readModelDisableOverridesMock.mockReturnValueOnce({
      disabledModels: { 'xd:image-without-guide': true },
    });
    await expect(listAvailableMediaModels('image.generate')).resolves.toMatchObject([
      { id: 'image-with-guide' },
    ]);

    readModelDisableOverridesMock.mockReturnValueOnce({ disabledProviders: { xd: true } });
    await expect(listAvailableMediaModels()).resolves.toEqual([]);
  });

  it('v5 目录不会把需要付费的媒体模型暴露为可用模型', async () => {
    serverApiFetchMock.mockResolvedValueOnce({
      ...payload,
      models: [
        payload.models[1],
        {
          ...payload.models[0],
          id: 'paid-image',
          availability: 'requires_payment',
        },
      ],
    });

    await expect(listAvailableMediaModels('image.generate')).resolves.toMatchObject([
      { id: 'image-with-guide', availability: 'available' },
    ]);
    expect(serverApiFetchMock).toHaveBeenCalledWith(
      '/api/model-access/models?schemaVersion=5',
      expect.objectContaining({ headers: { 'X-Cindy-Model-Capabilities': 'display_pricing' } }),
    );
  });

  it('namespaced modelId 唯一时继承旧裸 ID 的停用项', async () => {
    serverApiFetchMock.mockResolvedValueOnce({
      ...payload,
      models: [{ ...payload.models[1], id: 'openai/image-with-guide' }],
    });
    readModelDisableOverridesMock.mockReturnValueOnce({
      disabledModels: { 'xd:image-with-guide': true },
    });

    await expect(listAvailableMediaModels('image.generate')).resolves.toEqual([]);
  });

  it('拒绝旧版聊天目录，不把版本不匹配静默解释为空媒体列表', async () => {
    serverApiFetchMock.mockResolvedValueOnce({ ...payload, schemaVersion: 3 });

    await expect(listAvailableMediaModels()).rejects.toMatchObject({
      name: 'MediaModelCatalogError',
    });
  });

  it('按模型与连接已有的接口格式读取公开协议资料，不附带账号 token', async () => {
    serverApiFetchMock.mockResolvedValueOnce({
      modelId: 'image-with-guide',
      guide: {
        schemaVersion: 1,
        guideId: 'images-v1',
        revision: '2026-08-13.1',
        operations: [
          {
            capability: 'image.generate',
            request: {
              method: 'POST',
              path: '/images/generations',
              bodyEncoding: 'json',
              bodyModelPath: ['model'],
              timeoutMs: 1_000,
              maxRequestBytes: 1_024,
              maxResponseBytes: 1_024,
            },
            response: {
              mode: 'sync',
              media: [
                {
                  path: ['data', '*', 'url'],
                  encoding: 'url',
                  kind: 'image',
                  allowedUrlHosts: ['example.com'],
                },
              ],
            },
            instructions: '按协议组装请求。',
            exampleBody: { prompt: 'hello' },
            inputSchema: { type: 'object' },
            officialDocs: 'https://example.com/images-api',
          },
        ],
      },
    });

    await expect(fetchMediaInvocationGuide('image-with-guide')).resolves.toMatchObject({
      modelId: 'image-with-guide',
      guide: { guideId: 'images-v1', revision: '2026-08-13.1' },
    });
    expect(serverApiFetchMock).toHaveBeenLastCalledWith(
      '/api/model-access/invocation-guide?modelId=image-with-guide&protocol=gateway',
      expect.objectContaining({ token: null, skipAutoRefresh: true, skipSessionInvalidation: true }),
    );
  });

  it('私有模型别名保持完整，由 Server 根据接口格式选择说明', async () => {
    serverApiFetchMock.mockResolvedValueOnce({
      modelId: 'custom/image',
      guide: {
        schemaVersion: 1,
        guideId: 'openai-images-v1',
        revision: '2026-08-20.1',
        operations: [
          {
            capability: 'image.generate',
            request: {
              method: 'POST',
              path: '/images/generations',
              bodyEncoding: 'json',
              bodyModelPath: ['model'],
              timeoutMs: 1_000,
              maxRequestBytes: 1_024,
              maxResponseBytes: 1_024,
            },
            response: {
              mode: 'sync',
              media: [
                {
                  path: ['data', '*', 'url'],
                  encoding: 'url',
                  kind: 'image',
                  allowedUrlHosts: ['example.com'],
                },
              ],
            },
            instructions: '按协议组装请求。',
            exampleBody: { prompt: 'hello' },
            inputSchema: { type: 'object' },
            officialDocs: 'https://example.com/images-api',
          },
        ],
      },
    });

    await expect(fetchMediaInvocationGuide('custom/image', 'openai')).resolves.toMatchObject({
      modelId: 'custom/image',
      guide: { guideId: 'openai-images-v1' },
    });
    expect(serverApiFetchMock).toHaveBeenLastCalledWith(
      '/api/model-access/invocation-guide?modelId=custom%2Fimage&protocol=openai',
      expect.any(Object),
    );
  });

  it('把更高 Guide schemaVersion 分类为客户端需要升级', async () => {
    serverApiFetchMock.mockResolvedValueOnce({
      modelId: 'image-with-guide',
      guide: { schemaVersion: 2 },
    });

    await expect(fetchMediaInvocationGuide('image-with-guide')).rejects.toMatchObject({
      code: 'CLIENT_UPGRADE_REQUIRED',
    } satisfies Partial<MediaGuideCompatibilityError>);
  });

  it('批量预检缓存 modelId 对应的协议 Guide', async () => {
    const modelId = 'openai/image-with-guide';
    const paidModelId = 'openai/paid-image';
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'openai-images-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };
    serverApiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        return {
          ...payload,
          models: [
            { ...payload.models[1], id: modelId },
            {
              ...payload.models[1],
              id: paidModelId,
              availability: 'requires_payment',
            },
          ],
        };
      }
      if (path === '/api/model-access/invocation-guides') {
        return {
          guides: [
            { modelId, guide },
            { modelId: paidModelId, guide: { ...guide, guideId: 'paid-images-v1' } },
          ],
        };
      }
      throw new Error(`unexpected path: ${path}`);
    });

    await expect(
      listExecutableMediaModels(['image.generate'], { forceRefresh: true }),
    ).resolves.toMatchObject({ models: [{ id: modelId }] });
    readModelDisableOverridesMock.mockReturnValue({ disabledProviders: { xd: true } });
    await expect(listExecutableMediaModels(['image.generate'], { includeDisabled: true }))
      .resolves.toMatchObject({ models: [{ id: modelId }] });
    readModelDisableOverridesMock.mockReturnValue({});
    resetExecutableMediaModelCache();
    isCatalogMediaModelVisibleMock.mockImplementation(
      (_providerId: string, id: string, _defaultEnabled?: boolean) => id !== modelId,
    );
    await expect(
      listExecutableMediaModels(['image.generate'], { forceRefresh: true }),
    ).resolves.toMatchObject({ models: [] });
    expect(
      isMediaModelExecutableForLegacyInput(modelId, 'image.generate'),
    ).toBe(true);
    guide.guideId = 'opaque-server-metadata';
    await listExecutableMediaModels(['image.generate'], { forceRefresh: true });
    expect(
      isMediaModelExecutableForLegacyInput(modelId, 'image.generate'),
    ).toBe(true);
    guide.operations[0].inputSchema.required = ['native_parameter'];
    await listExecutableMediaModels(['image.generate'], { forceRefresh: true });
    expect(
      isMediaModelExecutableForLegacyInput(modelId, 'image.generate'),
    ).toBe(false);
    expect(isMediaModelExecutable(modelId, 'image.generate')).toBe(true);
    expect(isMediaModelExecutable(paidModelId, 'image.generate')).toBe(false);
  });

  it('reuses prefetched gateway models during executable media preflight without re-fetching /models', async () => {
    const modelId = 'openai/image-with-guide';
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'openai-images-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };
    serverApiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        return { guides: [{ modelId, guide }] };
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const result = await listExecutableMediaModels(['image.generate'], {
      forceRefresh: true,
      gatewayModels: [
        { ...payload.models[3] },
        { ...payload.models[1], id: modelId },
        { ...payload.models[0], id: 'openai/paid-image', availability: 'requires_payment' },
      ],
    });

    expect(result.models).toMatchObject([{ id: modelId, providerId: 'xd' }]);
    expect(serverApiFetchMock).toHaveBeenCalledTimes(1);
    expect(serverApiFetchMock).toHaveBeenCalledWith(
      '/api/model-access/invocation-guides',
      expect.any(Object),
    );
    expect(isMediaModelExecutable(modelId, 'image.generate')).toBe(true);
    expect(isMediaModelExecutable('openai/paid-image', 'image.generate')).toBe(false);
  });

  it('skips both /models and /invocation-guides when prefetched gateway models have no eligible media models', async () => {
    serverApiFetchMock.mockRejectedValue(new Error('should not fetch'));

    const result = await listExecutableMediaModels([], {
      forceRefresh: true,
      gatewayModels: [
        { ...payload.models[3] },
        { ...payload.models[0], availability: 'requires_payment' },
      ],
    });

    expect(result).toEqual({ models: [], unavailable: [], candidateCount: 0 });
    expect(serverApiFetchMock).not.toHaveBeenCalled();
  });

  it('fetches /models and /invocation-guides in parallel during standalone cold preflight', async () => {
    let resolveModels!: (value: unknown) => void;
    let resolveGuides!: (value: unknown) => void;
    const requestedPaths: string[] = [];
    serverApiFetchMock.mockImplementation((path: string) => {
      requestedPaths.push(path);
      if (path.startsWith('/api/model-access/models')) {
        return new Promise((resolve) => {
          resolveModels = resolve;
        });
      }
      if (path === '/api/model-access/invocation-guides') {
        return new Promise((resolve) => {
          resolveGuides = resolve;
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const pending = listExecutableMediaModels([], { forceRefresh: true });
    await vi.waitFor(() => {
      expect(requestedPaths).toEqual([
        '/api/model-access/models?schemaVersion=5',
        '/api/model-access/invocation-guides',
      ]);
    });

    resolveModels({ ...payload, models: [] });
    resolveGuides({ guides: [] });
    await expect(pending).resolves.toEqual({ models: [], unavailable: [], candidateCount: 0 });
  });

  it('coalesces concurrent listAvailableMediaModels requests and isolates after cache reset, endpoint, or owner changes', async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    let resolveThird!: (value: unknown) => void;
    let resolveFourth!: (value: unknown) => void;
    serverApiFetchMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveThird = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFourth = resolve; }));

    const firstA = listAvailableMediaModels('image.generate');
    const firstB = listAvailableMediaModels('image.edit');
    await vi.waitFor(() => expect(serverApiFetchMock).toHaveBeenCalledTimes(1));

    resetExecutableMediaModelCache();
    const afterReset = listAvailableMediaModels('image.generate');
    await vi.waitFor(() => expect(serverApiFetchMock).toHaveBeenCalledTimes(2));

    resolveFirst(payload);
    resolveSecond({ ...payload, models: [payload.models[1]] });

    const [resA, resB, resReset] = await Promise.all([firstA, firstB, afterReset]);
    expect(resA.map((m) => m.id)).toEqual(['image-without-guide', 'image-with-guide']);
    expect(resB.map((m) => m.id)).toEqual(['image-with-guide']);
    expect(resReset.map((m) => m.id)).toEqual(['image-with-guide']);

    const ownerAFlight = listAvailableMediaModels('image.generate');
    await vi.waitFor(() => expect(serverApiFetchMock).toHaveBeenCalledTimes(3));
    activeDataOwnerIdMock.mockReturnValue('owner-b');
    const ownerBFlight = listAvailableMediaModels('image.generate');
    await vi.waitFor(() => expect(serverApiFetchMock).toHaveBeenCalledTimes(4));

    resolveThird(payload);
    resolveFourth({ ...payload, models: [payload.models[1]] });

    await expect(ownerAFlight).rejects.toBeInstanceOf(MediaModelCatalogError);
    await expect(ownerBFlight).resolves.toMatchObject([{ id: 'image-with-guide' }]);
  });

  it('bypasses stale inflight refreshes on forceRefresh or prefetched gatewayModels and prevents stale overwrites', async () => {
    const paidModelId = 'openai/paid-image';
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'paid-images-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };

    let resolveStaleModels!: (value: unknown) => void;
    let resolveStaleGuides!: (value: unknown) => void;
    let guidesCalls = 0;
    serverApiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        return new Promise((resolve) => { resolveStaleModels = resolve; });
      }
      if (path === '/api/model-access/invocation-guides') {
        guidesCalls += 1;
        if (guidesCalls === 1) {
          return new Promise((resolve) => { resolveStaleGuides = resolve; });
        }
        return Promise.resolve({ guides: [{ modelId: paidModelId, guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const staleInflight = listExecutableMediaModels(['image.generate']);
    await vi.waitFor(() => expect(guidesCalls).toBe(1));

    const refreshed = await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [
        { ...payload.models[1], id: paidModelId, availability: 'available' },
      ],
    });
    expect(refreshed.models).toMatchObject([{ id: paidModelId }]);
    expect(isMediaModelExecutable(paidModelId, 'image.generate')).toBe(true);

    resolveStaleModels({
      ...payload,
      models: [{ ...payload.models[1], id: paidModelId, availability: 'requires_payment' }],
    });
    resolveStaleGuides({ guides: [{ modelId: paidModelId, guide }] });

    await expect(staleInflight).resolves.toMatchObject({
      models: [{ id: paidModelId }],
    });
    expect(isMediaModelExecutable(paidModelId, 'image.generate')).toBe(true);
    await expect(listExecutableMediaModels(['image.generate'])).resolves.toMatchObject({
      models: [{ id: paidModelId }],
    });
  });

  it('bypasses stale gatewayMediaModelsInflight when forceRefresh runs without prefetched gatewayModels', async () => {
    let resolveStale!: (value: unknown) => void;
    let modelsCalls = 0;
    serverApiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        modelsCalls += 1;
        if (modelsCalls === 1) {
          return new Promise((resolve) => { resolveStale = resolve; });
        }
        return Promise.resolve({ ...payload, models: [] });
      }
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({ guides: [] });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const staleAvailable = listAvailableMediaModels('image.generate');
    await vi.waitFor(() => expect(modelsCalls).toBe(1));

    const forced = await listExecutableMediaModels([], {
      forceRefresh: true,
      includeSharedImages: false,
    });
    expect(modelsCalls).toBe(2);
    expect(forced.models).toEqual([]);

    resolveStale(payload);
    const staleResult = await staleAvailable;
    expect(staleResult.map((m) => m.id)).toEqual(['image-without-guide', 'image-with-guide']);
  });

  it('skips shared image catalog lookup and prevents concurrent /models fan-out when includeSharedImages is false', async () => {
    const videoModelId = 'openai/video-with-guide';
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'video-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'video.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/videos/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'video' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/videos-api',
        },
      ],
    };

    listSharedImageModelsMock.mockImplementation(() => new Promise(() => {}));
    let resolveGuides!: (value: unknown) => void;
    const requestedPaths: string[] = [];
    serverApiFetchMock.mockImplementation((path: string) => {
      requestedPaths.push(path);
      if (path === '/api/model-access/invocation-guides') {
        return new Promise((resolve) => { resolveGuides = resolve; });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const syncPreflight = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [{ ...payload.models[2], id: videoModelId }],
    });
    const concurrentVideo = listExecutableMediaModels(['video.generate']);

    await vi.waitFor(() => expect(requestedPaths).toEqual(['/api/model-access/invocation-guides']));
    expect(listSharedImageModelsMock).not.toHaveBeenCalled();

    resolveGuides({ guides: [{ modelId: videoModelId, guide }] });
    const [syncResult, videoResult] = await Promise.all([syncPreflight, concurrentVideo]);
    expect(syncResult.models).toMatchObject([{ id: videoModelId }]);
    expect(videoResult.models).toMatchObject([{ id: videoModelId }]);
    expect(requestedPaths).toEqual(['/api/model-access/invocation-guides']);
  });

  it('never leaks the new account executable media snapshot to an older account inflight refresh', async () => {
    const modelA = 'openai/account-a-image';
    const modelB = 'openai/account-b-image';
    const makeGuide = (guideId: string) => ({
      schemaVersion: 1 as const,
      guideId,
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    });

    let resolveModelsA!: (value: unknown) => void;
    let resolveGuidesA!: (value: unknown) => void;
    let callPhase: 'a' | 'b' = 'a';
    serverApiFetchMock.mockImplementation((path: string) => {
      if (callPhase === 'a') {
        if (path.startsWith('/api/model-access/models')) {
          return new Promise((resolve) => { resolveModelsA = resolve; });
        }
        if (path === '/api/model-access/invocation-guides') {
          return new Promise((resolve) => { resolveGuidesA = resolve; });
        }
      } else {
        if (path.startsWith('/api/model-access/models')) {
          return Promise.resolve({ ...payload, models: [{ ...payload.models[1], id: modelB }] });
        }
        if (path === '/api/model-access/invocation-guides') {
          return Promise.resolve({ guides: [{ modelId: modelB, guide: makeGuide('guide-b') }] });
        }
      }
      throw new Error(`unexpected path: ${path}`);
    });

    activeDataOwnerIdMock.mockReturnValue('owner-a');
    const accountAPrimary = listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    const accountACoalesced = listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    await vi.waitFor(() => expect(resolveModelsA).toBeDefined());

    resetExecutableMediaModelCache();
    activeDataOwnerIdMock.mockReturnValue('owner-b');
    callPhase = 'b';
    const accountBResult = await listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    expect(accountBResult.models).toMatchObject([{ id: modelB }]);

    resolveModelsA({ ...payload, models: [{ ...payload.models[1], id: modelA }] });
    resolveGuidesA({ guides: [{ modelId: modelA, guide: makeGuide('guide-a') }] });

    await expect(accountAPrimary).rejects.toBeInstanceOf(MediaModelCatalogError);
    await expect(accountACoalesced).rejects.toBeInstanceOf(MediaModelCatalogError);
    expect(isMediaModelExecutable(modelB, 'image.generate')).toBe(true);
    expect(isMediaModelExecutable(modelA, 'image.generate')).toBe(false);
  });

  it('keeps gateway media models when same-scope catalog resets or forceRefresh run alongside local provider models', async () => {
    const localProviderModel = {
      id: 'local-byok-image',
      name: 'Local BYOK Image',
      providerId: 'byok-provider',
      mode: 'image_generation' as const,
      modalities: { input: ['text'], output: ['image'] },
    };
    listProviderMediaModelsMock.mockReturnValue([localProviderModel]);

    const guide = {
      schemaVersion: 1 as const,
      guideId: 'sync-image-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };

    let resolveAvail!: (value: unknown) => void;
    serverApiFetchMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveAvail = resolve; }),
    );
    const availablePromise = listAvailableMediaModels('image.generate');
    await vi.waitFor(() => expect(resolveAvail).toBeDefined());
    resetExecutableMediaModelCache();
    resolveAvail({ ...payload, models: [payload.models[1]] });
    const availableModels = await availablePromise;
    expect(availableModels.map((m) => m.id)).toEqual(['image-with-guide', 'local-byok-image']);

    let resolveExecModels!: (value: unknown) => void;
    let resolveExecGuides!: (value: unknown) => void;
    let resolveSyncGuides!: (value: unknown) => void;
    let guideReqCount = 0;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        return new Promise((resolve) => { resolveExecModels = resolve; });
      }
      if (path === '/api/model-access/invocation-guides') {
        guideReqCount += 1;
        if (guideReqCount === 1) {
          return new Promise((resolve) => { resolveExecGuides = resolve; });
        }
        return new Promise((resolve) => { resolveSyncGuides = resolve; });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const inflightExec = listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    await vi.waitFor(() => expect(resolveExecGuides).toBeDefined());

    resetExecutableMediaModelCache();
    const syncExec = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [{ ...payload.models[1], id: 'synced-gateway-image' }],
    });
    await vi.waitFor(() => expect(resolveSyncGuides).toBeDefined());

    resolveExecModels({ ...payload, models: [payload.models[1]] });
    resolveExecGuides({ guides: [{ modelId: 'image-with-guide', guide }] });
    resolveSyncGuides({ guides: [{ modelId: 'synced-gateway-image', guide }] });

    const [execResult, syncResult] = await Promise.all([inflightExec, syncExec]);
    expect(execResult.models.map((m) => m.id)).toEqual(['synced-gateway-image', 'local-byok-image']);
    expect(syncResult.models.map((m) => m.id)).toEqual(['synced-gateway-image', 'local-byok-image']);

    resetExecutableMediaModelCache();
    let resolveStandaloneModels!: (value: unknown) => void;
    let resolveStandaloneGuides!: (value: unknown) => void;
    let standaloneModelsCalls = 0;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        standaloneModelsCalls += 1;
        if (standaloneModelsCalls === 1) {
          return new Promise((resolve) => { resolveStandaloneModels = resolve; });
        }
        return Promise.resolve({ ...payload, models: [payload.models[1]] });
      }
      if (path === '/api/model-access/invocation-guides') {
        if (standaloneModelsCalls === 1) {
          return new Promise((resolve) => { resolveStandaloneGuides = resolve; });
        }
        return Promise.resolve({ guides: [{ modelId: 'image-with-guide', guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const resetOnlyExec = listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    await vi.waitFor(() => expect(resolveStandaloneGuides).toBeDefined());
    resetExecutableMediaModelCache();
    resolveStandaloneModels({ ...payload, models: [payload.models[1]] });
    resolveStandaloneGuides({ guides: [{ modelId: 'image-with-guide', guide }] });
    const resetOnlyResult = await resetOnlyExec;
    expect(resetOnlyResult.models.map((m) => m.id)).toEqual(['image-with-guide', 'local-byok-image']);
    expect(isMediaModelExecutable('image-with-guide', 'image.generate')).toBe(false);

    const followUp = await listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    expect(standaloneModelsCalls).toBe(2);
    expect(followUp.models.map((m) => m.id)).toEqual(['image-with-guide', 'local-byok-image']);
  });

  it('rejects instead of falling back to local provider models when owner or endpoint changes mid-flight', async () => {
    const localProviderModel = {
      id: 'local-byok-image',
      name: 'Local BYOK Image',
      providerId: 'byok-provider',
      mode: 'image_generation' as const,
      modalities: { input: ['text'], output: ['image'] },
    };
    listProviderMediaModelsMock.mockReturnValue([localProviderModel]);

    let resolveAvail!: (value: unknown) => void;
    serverApiFetchMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveAvail = resolve; }),
    );
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    const availablePromise = listAvailableMediaModels('image.generate');
    await vi.waitFor(() => expect(resolveAvail).toBeDefined());
    activeDataOwnerIdMock.mockReturnValue('owner-b');
    resolveAvail(payload);
    await expect(availablePromise).rejects.toBeInstanceOf(MediaModelCatalogError);

    resetExecutableMediaModelCache();
    let resolveModels!: (value: unknown) => void;
    let resolveGuides!: (value: unknown) => void;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        return new Promise((resolve) => { resolveModels = resolve; });
      }
      if (path === '/api/model-access/invocation-guides') {
        return new Promise((resolve) => { resolveGuides = resolve; });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const execPromise = listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    await vi.waitFor(() => expect(resolveGuides).toBeDefined());
    getClientEndpointMock.mockReturnValue('https://model-access-cn.example.com');
    resolveModels({ ...payload, models: [payload.models[1]] });
    resolveGuides({ guides: [] });
    await expect(execPromise).rejects.toBeInstanceOf(MediaModelCatalogError);
  });

  it('scopes executability checks and refresh backoff by active owner and endpoint without reset', async () => {
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'scoped-image-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };

    activeDataOwnerIdMock.mockReturnValue('owner-a');
    getClientEndpointMock.mockReturnValue('https://model-access.example.com');
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path.startsWith('/api/model-access/models')) {
        return Promise.resolve({ ...payload, models: [payload.models[1]] });
      }
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({ guides: [{ modelId: 'image-with-guide', guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    await listExecutableMediaModels(['image.generate'], { includeSharedImages: false });
    expect(isMediaModelExecutable('image-with-guide', 'image.generate')).toBe(true);
    expect(isMediaModelExecutableForLegacyInput('image-with-guide', 'image.generate')).toBe(true);

    activeDataOwnerIdMock.mockReturnValue('owner-b');
    expect(isMediaModelExecutable('image-with-guide', 'image.generate')).toBe(false);
    expect(isMediaModelExecutableForLegacyInput('image-with-guide', 'image.generate')).toBe(false);

    activeDataOwnerIdMock.mockReturnValue('owner-a');
    expect(isMediaModelExecutable('image-with-guide', 'image.generate')).toBe(true);
    getClientEndpointMock.mockReturnValue('https://model-access-cn.example.com');
    expect(isMediaModelExecutable('image-with-guide', 'image.generate')).toBe(false);
    expect(isMediaModelExecutableForLegacyInput('image-with-guide', 'image.generate')).toBe(false);

    resetExecutableMediaModelCache();
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    getClientEndpointMock.mockReturnValue('https://model-access.example.com');

    let fetchCount = 0;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      fetchCount += 1;
      if (activeDataOwnerIdMock() === 'owner-a') {
        return Promise.reject(new Error('owner-a outage'));
      }
      if (getClientEndpointMock() === 'https://model-access.example.com') {
        return Promise.reject(new Error('global-endpoint outage'));
      }
      if (path.startsWith('/api/model-access/models')) {
        return Promise.resolve({ ...payload, models: [payload.models[1]] });
      }
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({ guides: [{ modelId: 'image-with-guide', guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    await expect(
      listExecutableMediaModels(['image.generate'], { includeSharedImages: false }),
    ).rejects.toThrow('owner-a outage');
    const callsAfterOwnerAFail = fetchCount;

    await expect(
      listExecutableMediaModels(['image.generate'], { includeSharedImages: false }),
    ).rejects.toThrow('owner-a outage');
    expect(fetchCount).toBe(callsAfterOwnerAFail);

    activeDataOwnerIdMock.mockReturnValue('owner-b');
    await expect(
      listExecutableMediaModels(['image.generate'], { includeSharedImages: false }),
    ).rejects.toThrow('global-endpoint outage');
    const callsAfterGlobalFail = fetchCount;
    expect(callsAfterGlobalFail).toBeGreaterThan(callsAfterOwnerAFail);

    await expect(
      listExecutableMediaModels(['image.generate'], { includeSharedImages: false }),
    ).rejects.toThrow('global-endpoint outage');
    expect(fetchCount).toBe(callsAfterGlobalFail);

    getClientEndpointMock.mockReturnValue('https://model-access-cn.example.com');
    const cnResult = await listExecutableMediaModels(['image.generate'], {
      includeSharedImages: false,
    });
    expect(cnResult.models.map((m) => m.id)).toEqual(['image-with-guide']);
    expect(isMediaModelExecutable('image-with-guide', 'image.generate')).toBe(true);
  });

  it('produces a stable scoped executable media capabilities signature', async () => {
    resetExecutableMediaModelCache();
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    getClientEndpointMock.mockReturnValue('https://model-access.example.com');
    expect(getExecutableMediaCapabilitiesSignature()).toBe('[]');
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'sig-image-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };
    const gatewayModels = [
      { ...payload.models[1], id: 'sig-image-b', name: 'Sig Image B' },
      { ...payload.models[1], id: 'sig-image-a', name: 'Sig Image A' },
    ];
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({
          guides: [
            { modelId: 'sig-image-b', guide },
            { modelId: 'sig-image-a', guide },
          ],
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await listExecutableMediaModels(['image.generate'], { includeSharedImages: false, gatewayModels });
    const sig1 = getExecutableMediaCapabilitiesSignature();
    expect(sig1).not.toBe('[]');
    expect(sig1.indexOf('sig-image-a')).toBeLessThan(sig1.indexOf('sig-image-b'));
    await listExecutableMediaModels(['image.generate'], { forceRefresh: true, includeSharedImages: false, gatewayModels });
    expect(getExecutableMediaCapabilitiesSignature()).toBe(sig1);
    activeDataOwnerIdMock.mockReturnValue('owner-b');
    expect(getExecutableMediaCapabilitiesSignature()).toBe('[]');
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    expect(getExecutableMediaCapabilitiesSignature()).toBe(sig1);
    resetExecutableMediaModelCache();
    expect(getExecutableMediaCapabilitiesSignature()).toBe('[]');
  });

  it('prunes removed, paywalled, and narrowed-modality media models synchronously and retries newly added models after backoff', async () => {
    resetExecutableMediaModelCache();
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    getClientEndpointMock.mockReturnValue('https://model-access.example.com');
    const makeOp = (capability: 'image.generate' | 'image.edit') => ({
      capability,
      request: {
        method: 'POST' as const,
        path: '/images/generations',
        bodyEncoding: 'json' as const,
        bodyModelPath: ['model'],
        timeoutMs: 1_000,
        maxRequestBytes: 1_024,
        maxResponseBytes: 1_024,
      },
      response: {
        mode: 'sync' as const,
        media: [
          {
            path: ['data', '*', 'url'],
            encoding: 'url' as const,
            kind: 'image' as const,
            allowedUrlHosts: ['example.com'],
          },
        ],
      },
      instructions: '按协议组装请求。',
      exampleBody: { prompt: 'hello' },
      inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
      officialDocs: 'https://example.com/images-api',
    });
    const dualGuide = {
      schemaVersion: 1 as const,
      guideId: 'dual-image-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [makeOp('image.generate'), makeOp('image.edit')],
    };
    const modelA = {
      ...payload.models[1],
      id: 'prune-image-a',
      name: 'Prune Image A',
      modalities: { input: ['text', 'image'], output: ['image'] },
    };
    const modelB = {
      ...payload.models[1],
      id: 'prune-image-b',
      name: 'Prune Image B',
      modalities: { input: ['text', 'image'], output: ['image'] },
    };
    const modelC = {
      ...payload.models[1],
      id: 'prune-image-c',
      name: 'Prune Image C',
      modalities: { input: ['text'], output: ['image'] },
    };
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({
          guides: [
            { modelId: 'prune-image-a', guide: dualGuide },
            { modelId: 'prune-image-b', guide: dualGuide },
          ],
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA, modelB],
    });
    expect(isMediaModelExecutable('prune-image-a', 'image.generate')).toBe(true);
    expect(isMediaModelExecutable('prune-image-b', 'image.edit')).toBe(true);

    const narrowedB = { ...modelB, modalities: { input: ['text'], output: ['image'] } };
    const paywalledA = { ...modelA, availability: 'requires_payment' as const };
    reconcileExecutableMediaModelCache([paywalledA, narrowedB, modelC]);

    expect(isMediaModelExecutable('prune-image-a', 'image.generate')).toBe(false);
    expect(isMediaModelExecutable('prune-image-b', 'image.generate')).toBe(true);
    expect(isMediaModelExecutable('prune-image-b', 'image.edit')).toBe(false);
    expect(isMediaModelExecutable('prune-image-c', 'image.generate')).toBe(false);

    serverApiFetchMock.mockReset().mockRejectedValue(new Error('guides 503'));
    const failedWarm = await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [paywalledA, narrowedB, modelC],
    });
    expect(failedWarm.refreshError).toBeInstanceOf(Error);
    expect(failedWarm.models.map((m) => m.id)).toEqual(['prune-image-b']);
    expect(failedWarm.unavailable).toEqual([
      expect.objectContaining({
        modelId: 'prune-image-c',
        errorCode: 'GUIDE_SERVICE_UNAVAILABLE',
        retryable: true,
      }),
    ]);

    const backoffWarm = await listExecutableMediaModels(['image.generate'], {
      includeSharedImages: false,
    });
    expect(backoffWarm.refreshError).toBeInstanceOf(Error);
    expect(backoffWarm.models.map((m) => m.id)).toEqual(['prune-image-b']);
    expect(backoffWarm.unavailable).toEqual([
      expect.objectContaining({
        modelId: 'prune-image-c',
        errorCode: 'GUIDE_SERVICE_UNAVAILABLE',
        retryable: true,
      }),
    ]);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    let guideCallsAfterBackoff = 0;
    try {
      serverApiFetchMock.mockReset().mockImplementation((path: string) => {
        if (path.startsWith('/api/model-access/models')) {
          return Promise.resolve({
            schemaVersion: 5,
            accountTier: 'free',
            models: [paywalledA, narrowedB, modelC],
          });
        }
        if (path === '/api/model-access/invocation-guides') {
          guideCallsAfterBackoff += 1;
          return Promise.resolve({
            guides: [
              { modelId: 'prune-image-b', guide: dualGuide },
              { modelId: 'prune-image-c', guide: dualGuide },
            ],
          });
        }
        throw new Error(`unexpected path: ${path}`);
      });
      const recovered = await listExecutableMediaModels(['image.generate'], {
        includeSharedImages: false,
      });
      expect(guideCallsAfterBackoff).toBe(1);
      expect(recovered.refreshError).toBeUndefined();
      expect(recovered.models.map((m) => m.id)).toEqual(['prune-image-b', 'prune-image-c']);
      expect(isMediaModelExecutable('prune-image-c', 'image.generate')).toBe(true);
    } finally {
      nowSpy.mockRestore();
      resetExecutableMediaModelCache();
    }
  });

  it('awaits a newer inflight refresh instead of returning an unrefreshed reconciled snapshot', async () => {
    resetExecutableMediaModelCache();
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    getClientEndpointMock.mockReturnValue('https://model-access.example.com');
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'inflight-image-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };
    const modelA = { ...payload.models[1], id: 'race-image-a', name: 'Race Image A' };
    const modelB = { ...payload.models[1], id: 'race-image-b', name: 'Race Image B' };

    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({ guides: [{ modelId: 'race-image-a', guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA],
    });
    expect(isMediaModelExecutable('race-image-a', 'image.generate')).toBe(true);

    let resolveFlight2!: (value: unknown) => void;
    let resolveFlight3!: (value: unknown) => void;
    let guideCalls = 0;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        guideCalls += 1;
        if (guideCalls === 1) return new Promise((resolve) => { resolveFlight2 = resolve; });
        return new Promise((resolve) => { resolveFlight3 = resolve; });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    reconcileExecutableMediaModelCache([modelA, modelB]);
    const flight2 = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA, modelB],
    });
    await vi.waitFor(() => expect(resolveFlight2).toBeDefined());

    const flight3 = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA, modelB],
    });
    await vi.waitFor(() => expect(resolveFlight3).toBeDefined());

    resolveFlight2({ guides: [{ modelId: 'race-image-a', guide }] });
    await Promise.resolve();
    resolveFlight3({
      guides: [
        { modelId: 'race-image-a', guide },
        { modelId: 'race-image-b', guide },
      ],
    });

    const [res2, res3] = await Promise.all([flight2, flight3]);
    expect(res2.models.map((m) => m.id)).toEqual(['race-image-a', 'race-image-b']);
    expect(res3.models.map((m) => m.id)).toEqual(['race-image-a', 'race-image-b']);
    expect(isMediaModelExecutable('race-image-b', 'image.generate')).toBe(true);

    let resolveOldFlight!: (value: unknown) => void;
    let resolveReplacementFlight!: (value: unknown) => void;
    let replaceCalls = 0;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        replaceCalls += 1;
        if (replaceCalls === 1) return new Promise((resolve) => { resolveOldFlight = resolve; });
        return new Promise((resolve) => { resolveReplacementFlight = resolve; });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const oldFlight = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA],
    });
    await vi.waitFor(() => expect(resolveOldFlight).toBeDefined());

    const modelC = { ...payload.models[1], id: 'race-image-c', name: 'Race Image C' };
    reconcileExecutableMediaModelCache([modelA, modelC]);
    const replacementFlight = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA, modelC],
    });
    await vi.waitFor(() => expect(resolveReplacementFlight).toBeDefined());

    resolveOldFlight({ guides: [{ modelId: 'race-image-a', guide }] });
    await Promise.resolve();
    resolveReplacementFlight({
      guides: [
        { modelId: 'race-image-a', guide },
        { modelId: 'race-image-c', guide },
      ],
    });

    const [oldRes, replaceRes] = await Promise.all([oldFlight, replacementFlight]);
    expect(oldRes.models.map((m) => m.id)).toEqual(['race-image-a', 'race-image-c']);
    expect(replaceRes.models.map((m) => m.id)).toEqual(['race-image-a', 'race-image-c']);

    let rejectFailingOldFlight!: (error: unknown) => void;
    let resolveNewerSuccessFlight!: (value: unknown) => void;
    let catchRaceCalls = 0;
    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        catchRaceCalls += 1;
        if (catchRaceCalls === 1) {
          return new Promise((_resolve, reject) => {
            rejectFailingOldFlight = reject;
          });
        }
        return new Promise((resolve) => {
          resolveNewerSuccessFlight = resolve;
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const failingOldFlight = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA, modelC],
    });
    await vi.waitFor(() => expect(rejectFailingOldFlight).toBeDefined());

    const modelD = { ...payload.models[1], id: 'race-image-d', name: 'Race Image D' };
    reconcileExecutableMediaModelCache([modelA, modelD]);
    const newerSuccessFlight = listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA, modelD],
    });
    await vi.waitFor(() => expect(resolveNewerSuccessFlight).toBeDefined());

    rejectFailingOldFlight(new Error('stale guides 503'));
    await Promise.resolve();
    resolveNewerSuccessFlight({
      guides: [
        { modelId: 'race-image-a', guide },
        { modelId: 'race-image-d', guide },
      ],
    });

    const [failedOldRes, newerSuccessRes] = await Promise.all([failingOldFlight, newerSuccessFlight]);
    expect(failedOldRes.refreshError).toBeUndefined();
    expect(failedOldRes.models.map((m) => m.id)).toEqual(['race-image-a', 'race-image-d']);
    expect(newerSuccessRes.models.map((m) => m.id)).toEqual(['race-image-a', 'race-image-d']);
    resetExecutableMediaModelCache();
  });

  it('clears the cache on full model replacement or mode change so 503 errors reject instead of returning empty snapshots', async () => {
    resetExecutableMediaModelCache();
    activeDataOwnerIdMock.mockReturnValue('owner-a');
    getClientEndpointMock.mockReturnValue('https://model-access.example.com');
    const guide = {
      schemaVersion: 1 as const,
      guideId: 'replace-image-v1',
      revision: '2026-08-20.1',
      connection: { providerId: 'xd' },
      operations: [
        {
          capability: 'image.generate' as const,
          request: {
            method: 'POST' as const,
            path: '/images/generations',
            bodyEncoding: 'json' as const,
            bodyModelPath: ['model'],
            timeoutMs: 1_000,
            maxRequestBytes: 1_024,
            maxResponseBytes: 1_024,
          },
          response: {
            mode: 'sync' as const,
            media: [
              {
                path: ['data', '*', 'url'],
                encoding: 'url' as const,
                kind: 'image' as const,
                allowedUrlHosts: ['example.com'],
              },
            ],
          },
          instructions: '按协议组装请求。',
          exampleBody: { prompt: 'hello' },
          inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
          officialDocs: 'https://example.com/images-api',
        },
      ],
    };
    const modelA = { ...payload.models[1], id: 'full-replace-a', name: 'Full Replace A' };
    const modelB = { ...payload.models[1], id: 'full-replace-b', name: 'Full Replace B' };

    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({ guides: [{ modelId: 'full-replace-a', guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA],
    });
    expect(isMediaModelExecutable('full-replace-a', 'image.generate')).toBe(true);

    reconcileExecutableMediaModelCache([modelB]);
    expect(isMediaModelExecutable('full-replace-a', 'image.generate')).toBe(false);
    serverApiFetchMock.mockReset().mockRejectedValue(new Error('guides 503'));
    await expect(
      listExecutableMediaModels([], {
        includeDisabled: true,
        forceRefresh: true,
        includeSharedImages: false,
        gatewayModels: [modelB],
      }),
    ).rejects.toThrow('guides 503');

    serverApiFetchMock.mockReset().mockImplementation((path: string) => {
      if (path === '/api/model-access/invocation-guides') {
        return Promise.resolve({ guides: [{ modelId: 'full-replace-a', guide }] });
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: [modelA],
    });
    expect(isMediaModelExecutable('full-replace-a', 'image.generate')).toBe(true);

    const modeChangedA = {
      ...modelA,
      mode: 'video_generation' as const,
      modalities: { input: ['text'], output: ['video'] },
    };
    reconcileExecutableMediaModelCache([modeChangedA]);
    expect(isMediaModelExecutable('full-replace-a', 'image.generate')).toBe(false);
    serverApiFetchMock.mockReset().mockRejectedValue(new Error('guides 503 after mode change'));
    await expect(
      listExecutableMediaModels([], {
        includeDisabled: true,
        forceRefresh: true,
        includeSharedImages: false,
        gatewayModels: [modeChangedA],
      }),
    ).rejects.toThrow('guides 503 after mode change');
    resetExecutableMediaModelCache();
  });
});
