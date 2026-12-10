import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildUserProvider, isOfficialOpenRouterModelsEndpoint, projectProviderMediaModels, BUNDLED_CATALOG, type Provider, type ProviderMediaModel } from '@cindy/model-providers';
import { createCustomImageChannel, registerCustomImageChannels } from '../customImageChannel.js';
import { pruneDynamicImageChannels } from '../byokImageChannel.js';
import { ImageChannelRegistry } from '../imageChannelRegistry.js';
import { customMediaAgents, customMediaMember, customMediaGuideProtocol, resolveCustomMediaConnection, mediaGuideModel, mediaGuideScope, mediaGuideTarget, isCustomMediaGuideProvider } from '../customMediaConnection.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const MODEL = 'team/gpt-image-2.5-sunburst';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

function provider(baseUrl = 'https://relay.example.invalid/proxy/v1'): Provider {
  return buildUserProvider({
    id: 'relay',
    name: 'My relay',
    auth: { method: 'apiKey' },
    runtimes: {
      pi: {
        baseUrl,
        wireProtocol: 'openai-chat',
        imageApi: 'openai-images',
        headers: { 'X-Team': 'drawing', 'Content-Type': 'wrong', Authorization: 'wrong-key' },
        models: [
          {
            id: MODEL,
            name: 'My image',
            mode: 'image_generation',
            modalities: { input: ['text', 'image'], output: ['image'] },
          },
        ],
      },
      codex: { baseUrl: 'https://other.example.invalid/v1', models: [] },
    },
  });
}

function harness(initial = provider()) {
  let current: Provider | undefined = initial;
  let owner = 'owner-a:1';
  let pending = false;
  let key: string | null = 'invalid-test-pi-key';
  const readApiKey = vi.fn((agent) => (agent === 'pi' ? key : 'invalid-test-other-key'));
  const fetchImplementation = vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), {
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const beforeDispatch = vi.fn();
  const channel = createCustomImageChannel({
    getProvider: () => current,
    readApiKey,
    getOwnerScopeKey: () => owner,
    isOwnerBoundaryPending: () => pending,
    fetchImplementation,
    beforeDispatch,
  });
  return {
    channel,
    readApiKey,
    fetchImplementation,
    beforeDispatch,
    setProvider: (value: Provider | undefined) => {
      current = value;
    },
    setKey: (value: string | null) => {
      key = value;
    },
    setOwner: (value: string) => {
      owner = value;
    },
    setPending: (value: boolean) => {
      pending = value;
    },
  };
}

describe('standalone custom OpenAI Images', () => {
  it.each([undefined, 'chat', 'responses'] as const)('lists and connects an OpenRouter dual-output model with runtime mode %s', mode => {
    const source = buildUserProvider({ id: 'openrouter-test', name: 'OpenRouter', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: MODEL, name: 'Dual', mode,
        defaultEnabled: false, modalities: { input: ['text'], output: ['text', 'image'] } }] },
    } });
    const { preserveOpenRouterImageMode } = createGhostProductionCallbacks<{
      preserveOpenRouterImageMode: (provider: Provider, model: ProviderMediaModel, metadata: { mode?: string }) => { mode?: string };
    }>({ source: new URL('../../maker-host/active-catalog.ts', import.meta.url), functions: ['preserveOpenRouterImageMode'] })({ isOfficialOpenRouterModelsEndpoint });
    const projected = projectProviderMediaModels(source, BUNDLED_CATALOG.modelRegistry, {
      userMetadata: (_id, media) => preserveOpenRouterImageMode(source, media, { mode }),
    });
    const callbacks = createGhostProductionCallbacks<{ listLocalProviderMediaModels: (visible: boolean) => unknown[] }>({
      functions: ['customMediaAgents', 'listLocalProviderMediaModels'],
    })({ getActiveCatalog: () => ({ providers: [projected] }), readModelDisableOverrides: () => ({}),
      isProviderDisabled: () => false, isModelDisabled: () => false,
      getImageChannelRegistry: () => ({ readyChannel: () => undefined }),
      declaredCustomMediaAgents: customMediaAgents, customMediaMember, isCustomMediaGuideProvider,
      isCatalogMediaModelVisible: (_provider: string, _id: string, enabled: boolean | undefined) => enabled !== false,
    });
    expect(source.models.pi![0]!.mode).toBe(mode);
    expect(source.imageModels![0]!.mode).toBe('image_generation');
    expect(callbacks.listLocalProviderMediaModels(false)).toEqual([expect.objectContaining({ id: MODEL, mode: 'image_generation', sourceAgent: 'pi' })]);
    expect(callbacks.listLocalProviderMediaModels(true)).toEqual([]);
    source.models.pi![0]!.defaultEnabled = true;
    expect(callbacks.listLocalProviderMediaModels(true)).toEqual([expect.objectContaining({ id: MODEL })]);
    expect(resolveCustomMediaConnection({ getProvider: () => source, readApiKey: () => 'test-key', isOwnerBoundaryPending: () => false },
      MODEL, 'image', { guideDriven: true, agent: 'pi' })).not.toBeNull();
    expect(mediaGuideScope(source, { providerId: source.id, modelId: MODEL, agent: 'pi' })).not.toBeNull();
  });
  it.each([undefined, 'chat', 'responses'] as const)('matches a dual-output Pi source when merged image modalities are image-only, mode %s', mode => {
    const source = buildUserProvider({ id: 'openrouter-test', name: 'OpenRouter', auth: { method: 'apiKey' }, runtimes: {
      'claude-code': { baseUrl: 'https://openrouter.ai/api', models: [{ id: MODEL, name: 'Image', mode: 'image_generation',
        modalities: { input: ['text'], output: ['image'] } }] },
      pi: { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: MODEL, name: 'Dual', mode,
        modalities: { input: ['text'], output: ['text', 'image'] } }] },
    } });
    const media = source.imageModels![0]!;
    expect(media.modalities?.output).toEqual(['image']);
    expect(customMediaAgents(source, media)).toEqual(expect.arrayContaining(['claude-code', 'pi']));
    expect(resolveCustomMediaConnection({ getProvider: () => source, readApiKey: () => 'test-key', isOwnerBoundaryPending: () => false },
      MODEL, 'image', { guideDriven: true, agent: 'pi' })).not.toBeNull();
    expect(mediaGuideScope(source, { providerId: source.id, modelId: MODEL, agent: 'pi' })).not.toBeNull();
  });
  it.each([undefined, 'chat', 'responses'] as const)('keeps the mixed-modality image projection through catalog metadata, mode %s', mode => {
    const source = buildUserProvider({ id: 'openrouter-test', name: 'OpenRouter', auth: { method: 'apiKey' }, runtimes: {
      'claude-code': { baseUrl: 'https://openrouter.ai/api', models: [{ id: MODEL, name: 'Image', mode: 'image_generation',
        modalities: { input: ['text'], output: ['image'] } }] },
      pi: { baseUrl: 'https://openrouter.ai/api/v1', imageApi: 'openai-images', models: [{ id: MODEL, name: 'Dual', mode,
        modalities: { input: ['text'], output: ['text', 'image'] } }] },
    } });
    const { preserveOpenRouterImageMode } = createGhostProductionCallbacks<{
      preserveOpenRouterImageMode: (provider: Provider, model: ProviderMediaModel, metadata: { mode?: string }) => { mode?: string };
    }>({ source: new URL('../../maker-host/active-catalog.ts', import.meta.url), functions: ['preserveOpenRouterImageMode'] })({ isOfficialOpenRouterModelsEndpoint });
    const projected = projectProviderMediaModels(source, BUNDLED_CATALOG.modelRegistry, {
      userMetadata: (_id, media) => preserveOpenRouterImageMode(source, media, { mode }),
    });
    expect(projected.imageModels).toEqual([expect.objectContaining({ id: MODEL, mode: 'image_generation' })]);
  });
  it('connects an OpenRouter OAuth account image projection through the cached token', () => {
    const source = buildUserProvider({ id: 'openrouter-oauth', name: 'OpenRouter', auth: {
      method: 'oauth',
      oauth: { authorizeUrl: 'https://openrouter.ai/auth', tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
        clientId: 'cindy', scopes: '', modelsDiscoveryUrl: 'https://openrouter.ai/api/v1/models' },
    }, runtimes: {
      pi: { baseUrl: 'https://openrouter.ai/api/v1', modelsUrl: 'https://openrouter.ai/api/v1/models',
        models: [{ id: MODEL, name: 'Dual', mode: 'chat', modalities: { input: ['text'], output: ['text', 'image'] } }] },
    } });
    const media = source.imageModels![0]!;
    const options = { getProvider: () => source, readApiKey: () => null, isOwnerBoundaryPending: () => false,
      readOAuthToken: () => 'oauth-key' };
    expect(isCustomMediaGuideProvider(source)).toBe(true);
    expect(source.routing.pi!.authStrategy).toBe('oauth-token');
    expect(customMediaAgents(source, media)).toEqual(['pi']);
    expect(resolveCustomMediaConnection({ ...options, readOAuthToken: () => null },
      MODEL, 'image', { guideDriven: true, agent: 'pi' })).toBeNull();
    expect(resolveCustomMediaConnection(options, MODEL, 'image', { guideDriven: true, agent: 'pi' }))
      .toMatchObject({ agent: 'pi', baseUrl: 'https://openrouter.ai/api/v1', headers: { authorization: 'Bearer oauth-key' } });
    expect(mediaGuideScope(source, { providerId: source.id, modelId: MODEL, agent: 'pi' })).not.toBeNull();
  });
  it('does not guide-drive another OAuth provider contract', () => {
    const source = buildUserProvider({ id: 'other-oauth', name: 'Other', auth: {
      method: 'oauth',
      oauth: { flow: 'device-code', deviceAuthorizationUrl: 'https://portal.nousresearch.com/api/oauth/device/code',
        tokenUrl: 'https://portal.nousresearch.com/api/oauth/token', clientId: 'hermes-cli', scopes: 'inference:invoke' },
    }, runtimes: {
      pi: { baseUrl: 'https://inference-api.nousresearch.com/v1', models: [{ id: MODEL, name: 'Dual', mode: 'chat',
        modalities: { input: ['text'], output: ['text', 'image'] } }] },
    } });
    expect(isCustomMediaGuideProvider(source)).toBe(false);
    expect(resolveCustomMediaConnection({ getProvider: () => source, readApiKey: () => null, isOwnerBoundaryPending: () => false,
      readOAuthToken: () => 'oauth-key' }, MODEL, 'image', { guideDriven: true, agent: 'pi' })).toBeNull();
  });
  it.each(['chat', 'responses'] as const)('retains the %s image projection through catalog metadata', mode => {
    const source = buildUserProvider({ id: 'openrouter-test', name: 'OpenRouter', auth: { method: 'apiKey' }, runtimes: {
      'claude-code': { baseUrl: 'https://openrouter.ai/api', models: [{ id: MODEL, name: 'Dual', mode,
        modalities: { input: ['text'], output: ['text', 'image'] } }] },
    } });
    const { preserveOpenRouterImageMode } = createGhostProductionCallbacks<{
      preserveOpenRouterImageMode: (provider: Provider, model: ProviderMediaModel, metadata: { mode?: string }) => { mode?: string };
    }>({ source: new URL('../../maker-host/active-catalog.ts', import.meta.url), functions: ['preserveOpenRouterImageMode'] })({ isOfficialOpenRouterModelsEndpoint });
    const projected = projectProviderMediaModels(source, BUNDLED_CATALOG.modelRegistry, {
      userMetadata: (_id, media) => preserveOpenRouterImageMode(source, media, { mode }),
    });
    expect(projected.models['claude-code']![0]!.mode).toBe(mode);
    expect(projected.imageModels).toEqual([expect.objectContaining({ id: MODEL, mode: 'image_generation' })]);
  });

  it.each([undefined, 'chat', 'responses'] as const)('does not match another provider with runtime mode %s', mode => {
    const source = provider();
    const media = source.imageModels![0]!;
    source.models.pi![0]!.mode = mode;
    source.models.pi![0]!.modalities = { input: ['text'], output: ['text', 'image'] };
    media.modalities = { input: ['text'], output: ['text', 'image'] };
    expect(customMediaAgents(source, media)).toEqual([]);
    expect(resolveCustomMediaConnection({ getProvider: () => source, readApiKey: () => 'test-key', isOwnerBoundaryPending: () => false },
      MODEL, 'image', { guideDriven: true, agent: 'pi' })).toBeNull();
    source.models.pi![0]!.mode = 'image_generation';
    expect(customMediaAgents(source, media)).toEqual(['pi']);
  });

  it.each(['openai', 'gemini', 'xai', 'codex-account'])('resolves the native %s Guide target without a chat declaration', (id) => {
    const native = { id, source: id === 'codex-account' ? 'user' : 'builtin',
      auth: { method: 'oauth', native: 'codex' }, models: {}, routing: {},
      imageModels: [{ id: MODEL, name: 'Image' }] } as unknown as Provider;
    const target = { providerId: id, agent: 'codex' as const, modelId: MODEL };
    expect(mediaGuideModel(native, target)).toMatchObject({ mode: 'image_generation' });
    expect(mediaGuideScope(native, target)).toEqual(expect.any(String));
    expect(mediaGuideTarget(native, target)).toEqual({ ...target, agent: 'pi' });
    expect(mediaGuideScope({ ...native, id: 'xd' }, { ...target, providerId: 'xd' })).toBeNull();
    const relay = provider();
    const custom = { providerId: relay.id, agent: 'pi' as const, modelId: MODEL };
    expect(mediaGuideTarget(relay, custom)).toBe(custom);
    expect(mediaGuideScope(relay, custom)).not.toBe(mediaGuideScope(relay, { ...custom, agent: 'codex' }));
  });
  it.each(['image_generation', 'video_generation'] as const)('discovers each declared %s protocol with multiple owners', (mode) => {
    const source = buildUserProvider({
      id: 'relay', name: 'Relay', auth: { method: 'apiKey' },
      runtimes: Object.fromEntries(['pi', 'codex'].map(agent => [agent, {
        baseUrl: `https://${agent}.example.invalid/v1`,
        ...(mode === 'image_generation' ? { imageApi: 'openai-images' } : { videoApi: 'openai-videos' }),
        models: [{ id: MODEL, name: 'Media', mode }],
      }])),
    });
    expect((mode === 'image_generation' ? source.imageModels : source.videoModels)?.[0]?.sourceAgent).toBeUndefined();
    for (const agent of ['pi', 'codex'] as const) {
      expect(customMediaGuideProtocol(source, MODEL, agent)).toBe(mode === 'image_generation' ? 'openai' : 'openai-videos');
    }
  });

  it.each([
    ['xai-videos', 'pi'], ['xai-videos', 'codex'],
    ['minimax-videos', 'pi'], ['minimax-videos', 'codex'],
    ['openai-videos', 'pi'], ['openai-videos', 'codex'],
  ] as const)('resolves the selected %s video runtime %s with its existing API base', (videoApi, agent) => {
    const source = buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' },
      runtimes: Object.fromEntries(['pi', 'codex'].map(runtime => [runtime, {
        baseUrl: `https://${runtime}.example.invalid`, videoApi,
        models: [{ id: MODEL, name: 'Video', mode: 'video_generation' }],
      }])),
    });
    expect(source.videoModels?.[0]?.sourceAgent).toBeUndefined();
    const readApiKey = vi.fn(runtime => `${runtime}-only-key`);
    const connection = resolveCustomMediaConnection({ getProvider: () => source, readApiKey,
      isOwnerBoundaryPending: () => false }, MODEL, 'video', { agent });
    expect(connection).toMatchObject({ agent, videoApi,
      baseUrl: `https://${agent}.example.invalid${videoApi === 'minimax-videos' ? '' : '/v1'}`,
      headers: { authorization: `Bearer ${agent}-only-key` },
    });
    expect(readApiKey).toHaveBeenCalledExactlyOnceWith(agent);
  });

  it.each([
    ['image_generation', 'image.generate', 'image.edit', 'image'],
    ['video_generation', 'video.generate', 'video.image_to_video', 'video'],
  ] as const)('filters %s sources before choosing a default for image input', (mode, generate, edit, output) => {
    const source = buildUserProvider({
      id: 'relay', name: 'Relay', auth: { method: 'apiKey' },
      runtimes: {
        pi: { baseUrl: 'https://pi.example.invalid/v1',
          ...(mode === 'image_generation' ? { imageApi: 'openai-images' as const } : { videoApi: 'openai-videos' as const }),
          models: [{ id: MODEL, name: 'Text only', mode, modalities: { input: ['text'], output: [output] } }] },
        codex: { baseUrl: 'https://codex.example.invalid/v1',
          models: [{ id: MODEL, name: 'Image input', mode, modalities: { input: ['text', 'image'], output: [output] } }] },
      },
    });
    const model = (mode === 'image_generation' ? source.imageModels : source.videoModels)![0]!;
    expect(model.sourceAgent).toBe('pi');
    expect(customMediaAgents(source, model, [generate])).toEqual(expect.arrayContaining(['pi', 'codex']));
    expect(customMediaAgents(source, model, [edit])).toEqual(['codex']);
    expect(customMediaAgents(source, model, [generate, edit])).toEqual(['codex']);
    source.models.codex![0]!.disabled = true;
    expect(customMediaAgents(source, model, [edit])).toEqual([]);
  });

  it('resolves the exact declared runtime for a Guide without altering its API base', () => {
    const source = provider('https://relay.example.invalid/custom/api');
    delete source.routing.pi!.imageApi;
    const readApiKey = vi.fn(() => 'test-owned-key');
    const options = { getProvider: () => source, readApiKey, isOwnerBoundaryPending: () => false };
    const connection = resolveCustomMediaConnection(options, MODEL, 'image', { guideDriven: true, agent: 'pi' });
    expect(connection).toMatchObject({ agent: 'pi', baseUrl: 'https://relay.example.invalid/custom/api', headers: { authorization: 'Bearer test-owned-key' } });
    expect(readApiKey).toHaveBeenCalledExactlyOnceWith('pi');
    expect(resolveCustomMediaConnection(options, MODEL, 'image', { guideDriven: true, agent: 'codex' })).toBeNull();
    expect(readApiKey).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['', 'google-generative-ai', 'gemini', { 'x-goog-api-key': 'fake-key' }],
    ['/openai', 'openai-chat', 'openai', { authorization: 'Bearer fake-key' }],
  ] as const)('uses the correct Guide and auth for the Google /v1beta%s model route', (suffix, wireProtocol, protocol, auth) => {
    const root = 'https://generativelanguage.googleapis.com/v1beta';
    const modelId = 'gemini-3.1-flash-image';
    const source = provider(`${root}/openai`);
    Object.assign(source.models.pi![0]!, { id: modelId, route: { baseUrl: `${root}${suffix}`, wireProtocol } });
    expect(customMediaGuideProtocol(source, modelId, 'pi')).toBe(protocol);
    const connection = resolveCustomMediaConnection({
      getProvider: () => source, readApiKey: () => 'fake-key', isOwnerBoundaryPending: () => false,
    }, modelId, 'image', { guideDriven: true, agent: 'pi' });
    expect(connection?.baseUrl).toBe(`${root}${suffix}`);
    expect(connection?.headers).toEqual({ 'x-team': 'drawing', ...auth });
  });

  it.each([
    ['runtime', 'google-generative-ai', 'x-goog-api-key'],
    ['model', 'google-generative-ai', 'x-goog-api-key'],
    ['model', 'anthropic-messages', 'x-api-key'],
    ['headers', 'openai-chat', 'x-goog-api-key'],
  ] as const)('reuses the selected connection authentication from %s (%s)', (level, protocol, header) => {
    const source = provider('https://relay.example.invalid/custom/api');
    delete source.routing.pi!.imageApi;
    if (level === 'runtime') source.routing.pi!.wireProtocol = protocol;
    if (level === 'model') source.models.pi![0]!.route = { baseUrl: source.routing.pi!.upstream, wireProtocol: protocol };
    if (level === 'headers') source.routing.pi!.headerOverride = { [header]: 'stale-configured-key' };
    const readApiKey = vi.fn(() => 'test-selected-key');
    const connection = resolveCustomMediaConnection({ getProvider: () => source, readApiKey,
      isOwnerBoundaryPending: () => false }, MODEL, 'image', { guideDriven: true, agent: 'pi' });
    expect(connection?.headers[header]).toBe('test-selected-key');
    expect(readApiKey).toHaveBeenCalledExactlyOnceWith('pi');
  });
  it('keeps URL-capable custom sources in Core but out of the legacy image channel', () => {
    const h = harness();
    const registry = new ImageChannelRegistry();
    registry.register('relay', h.channel);
    registry.register('existing', { ready: () => true, generateImage: vi.fn(), editImage: vi.fn() });
    expect(registry.isProviderLegacyReady('relay', MODEL)).toBe(false);
    expect(registry.isProviderLegacyReady('existing', MODEL)).toBe(true);
    expect(registry.isProviderReady('relay', MODEL)).toBe(true);
    expect(h.fetchImplementation).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex'] as const)('binds duplicate model IDs to the explicitly enabled Images connection, not %s', async (agent) => {
    const source = buildUserProvider({
      id: 'relay', name: 'Relay', auth: { method: 'apiKey' },
      runtimes: {
        [agent]: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: MODEL, name: 'Chat copy', mode: 'image_generation' }] },
        pi: { baseUrl: 'https://images.example.invalid/v1', imageApi: 'openai-images', models: [{ id: MODEL, name: 'Image', mode: 'image_generation' }] },
      },
    });
    const h = harness(source);
    expect(source.imageModels?.[0]?.sourceAgent).toBe('pi');
    expect(h.channel.isModelReady?.(MODEL)).toBe(true);
    await h.channel.generateImage({ model: MODEL, prompt: 'red circle', nativeParameters: { output_compression: 0 } });
    expect(h.fetchImplementation.mock.calls[0]?.[0]).toBe('https://images.example.invalid/v1/images/generations');
    expect(JSON.parse(String(h.fetchImplementation.mock.calls[0]?.[1]?.body)).output_compression).toBe(0);
    expect(h.readApiKey).not.toHaveBeenCalledWith(agent);
  });

  it('does not choose credentials when multiple Images connections declare the same model', () => {
    const source = buildUserProvider({
      id: 'relay', name: 'Relay', auth: { method: 'apiKey' },
      runtimes: Object.fromEntries(['pi', 'codex'].map(agent => [agent, {
        baseUrl: `https://${agent}.example.invalid/v1`, imageApi: 'openai-images',
        models: [{ id: MODEL, name: 'Image', mode: 'image_generation' }],
      }])),
    });
    const h = harness(source);
    expect(h.channel.isModelReady?.(MODEL)).toBe(false);
    expect(h.readApiKey).not.toHaveBeenCalled();
  });

  it('anchors the generated image to the endpoint that handled the POST', async () => {
    const h = harness();
    h.fetchImplementation.mockImplementationOnce(async () => {
      h.setProvider(provider('https://changed.example.invalid/v1'));
      return Response.json({ data: [{ url: '/media/gen/example.png?sig=opaque' }] });
    });
    const result = await h.channel.generateImage({ model: MODEL, prompt: 'red circle' });
    expect(result.data[0]?.url).toBe('https://relay.example.invalid/media/gen/example.png?sig=opaque');
  });

  it('bounds custom response bytes before JSON parsing', async () => {
    const h = harness();
    const cancel = vi.fn();
    h.fetchImplementation.mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1)); },
      cancel,
    })));
    await expect(h.channel.generateImage({ model: MODEL, prompt: 'circle' })).rejects.toThrow(/response.*limit/i);
    expect(cancel).toHaveBeenCalledOnce();
    expect(h.fetchImplementation).toHaveBeenCalledOnce();
  });

  it.each([
    ['https://relay.example.invalid', 'https://relay.example.invalid/v1/images/generations'],
    ['https://relay.example.invalid/v1/', 'https://relay.example.invalid/v1/images/generations'],
    ['http://127.0.0.1:8080/sub2api/v1', 'http://127.0.0.1:8080/sub2api/v1/images/generations'],
  ])('uses the configured endpoint %s, model and source runtime key', async (baseUrl, target) => {
    const h = harness(provider(baseUrl));
    expect(h.channel.ready()).toBe(true);
    await h.channel.generateImage({
      model: MODEL,
      prompt: 'red circle',
      size: '1024x1024',
      quality: 'high',
    });
    const [url, init] = h.fetchImplementation.mock.calls[0]!;
    expect(url).toBe(target);
    expect(init?.headers).toEqual({
      'x-team': 'drawing',
      authorization: 'Bearer invalid-test-pi-key',
      'Content-Type': 'application/json',
    });
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: MODEL,
      prompt: 'red circle',
      size: '1024x1024',
      quality: 'high',
    });
    expect(h.readApiKey).not.toHaveBeenCalledWith('codex');
    expect(h.beforeDispatch).toHaveBeenCalledWith(MODEL);
  });

  it('sends edits as multipart to the same source, retaining size, quality and reference bytes', async () => {
    const h = harness();
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-custom-images-'));
    folders.push(folder);
    const imagePath = path.join(folder, 'reference.png');
    await fs.writeFile(imagePath, PNG);
    h.fetchImplementation.mockResolvedValueOnce(Response.json({ data: [{ url: '/media/gen/example.png' }] }));
    const result = await h.channel.editImage({
      model: MODEL,
      prompt: 'blue circle',
      imagePaths: [imagePath],
      aspectRatio: '3:2',
      quality: 'max',
    });
    expect(result.data[0]?.url).toBe('https://relay.example.invalid/media/gen/example.png');
    const [url, init] = h.fetchImplementation.mock.calls[0]!;
    expect(url).toBe('https://relay.example.invalid/proxy/v1/images/edits');
    expect(init?.headers).not.toHaveProperty('Content-Type');
    const form = init?.body as FormData;
    expect(form.get('model')).toBe(MODEL);
    expect(form.get('size')).toBe('1536x1024');
    expect(form.get('quality')).toBe('max');
    expect(Buffer.from(await (form.get('image[]') as Blob).arrayBuffer())).toEqual(PNG);
  });

  it('does not infer an Images API from chat compatibility or a model name', () => {
    const source = provider();
    delete source.routing.pi!.imageApi;
    const h = harness(source);
    expect(h.channel.ready()).toBe(false);
  });

  it('does not borrow another runtime when the model owner has no key or API declaration', async () => {
    const h = harness();
    h.setKey(null);
    expect(h.channel.ready()).toBe(false);
    await expect(h.channel.generateImage({ model: MODEL, prompt: 'circle' })).rejects.toThrow(
      /未就绪/,
    );
    expect(h.fetchImplementation).not.toHaveBeenCalled();
    expect(h.readApiKey).not.toHaveBeenCalledWith('codex');
  });

  it('filters unsupported models within a ready provider and rejects their dispatch', async () => {
    const source = provider();
    source.imageModels!.push({ id: 'other-image', name: 'Other', sourceAgent: 'codex' });
    const h = harness(source);
    const registry = new ImageChannelRegistry();
    registry.register(source.id, h.channel);
    expect(registry.isProviderReady(source.id)).toBe(true);
    expect(registry.isProviderReady(source.id, MODEL)).toBe(true);
    expect(registry.isProviderReady(source.id, 'other-image')).toBe(false);
    expect(registry.isProviderEditReady(source.id, 'other-image')).toBe(false);
    expect(() => registry.resolve(source.id, 'other-image')).toThrow(/未就绪/);
    await expect(
      h.channel.generateImage({ model: 'other-image', prompt: 'circle' }),
    ).rejects.toThrow(/未就绪/);
  });

  it('uses updated configuration on the next call and releases revoked or removed connections', async () => {
    const h = harness();
    await h.channel.generateImage({ model: MODEL, prompt: 'circle' });
    h.setProvider(provider('https://changed.example.invalid/v1'));
    h.setKey('invalid-test-rotated-key');
    await h.channel.generateImage({ model: MODEL, prompt: 'circle' });
    expect(h.fetchImplementation.mock.calls[1]?.[0]).toBe(
      'https://changed.example.invalid/v1/images/generations',
    );
    expect(h.fetchImplementation.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: 'Bearer invalid-test-rotated-key',
    });
    h.setProvider(undefined);
    expect(h.channel.ready()).toBe(false);
    await expect(h.channel.generateImage({ model: MODEL, prompt: 'circle' })).rejects.toThrow(
      /未就绪/,
    );
    expect(h.fetchImplementation).toHaveBeenCalledTimes(2);
  });

  it('rejects a changed endpoint/key in the await before paid dispatch', async () => {
    const h = harness();
    const request = h.channel.generateImage({ model: MODEL, prompt: 'circle' });
    h.setKey('invalid-test-replaced-key');
    await expect(request).rejects.toThrow(/配置已变化/);
    expect(h.fetchImplementation).not.toHaveBeenCalled();
  });

  it('rejects results after an owner switch and hides sources during the boundary', async () => {
    const h = harness();
    h.fetchImplementation.mockImplementation(async () => {
      h.setOwner('owner-b:2');
      return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
    });
    await expect(h.channel.generateImage({ model: MODEL, prompt: 'circle' })).rejects.toThrow(
      /账号已切换/,
    );
    h.setPending(true);
    expect(h.channel.ready()).toBe(false);
  });

  it('supports explicitly unauthenticated loopback services without leaking chat auth headers', async () => {
    const source = provider('http://127.0.0.1:8080/v1');
    source.auth = { method: 'none' };
    source.routing.pi!.authStrategy = 'none';
    const h = harness(source);
    await h.channel.generateImage({ model: MODEL, prompt: 'circle' });
    expect(h.readApiKey).not.toHaveBeenCalled();
    expect(h.fetchImplementation.mock.calls[0]?.[1]?.headers).toEqual({
      'x-team': 'drawing',
      'Content-Type': 'application/json',
    });
    source.routing.pi!.upstream = 'https://remote.example.invalid/v1';
    expect(h.channel.ready()).toBe(false);
  });

  it('never switches sources or retries an upstream rejection', async () => {
    const h = harness();
    h.fetchImplementation.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { message: 'model access denied', code: 'permission_denied' },
        }),
        { status: 403 },
      ),
    );
    await expect(h.channel.generateImage({ model: MODEL, prompt: 'circle' })).rejects.toThrow(
      /HTTP 403/,
    );
    expect(h.fetchImplementation).toHaveBeenCalledTimes(1);
  });

  it('prunes a custom channel before a reused ID becomes a native subscription', () => {
    const source = provider();
    const h = harness(source);
    const registry = new ImageChannelRegistry();
    const registered = new Set<string>();
    registerCustomImageChannels(registry, [source], registered, () => h.channel);
    registerCustomImageChannels(registry, [source], registered, () => {
      throw new Error('duplicate');
    });
    expect(registry.resolve(source.id, MODEL)).toBe(h.channel);
    const native = { ...source, auth: { method: 'oauth' as const, native: 'codex' as const } };
    pruneDynamicImageChannels(registry, [native], new Set(), new Set(), registered);
    expect(registry.hasProvider(source.id)).toBe(false);
    expect(registered.size).toBe(0);
    registerCustomImageChannels(registry, [native], registered, () => h.channel);
    expect(registry.hasProvider(source.id)).toBe(false);
  });
});
