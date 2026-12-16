import { describe, expect, it, vi } from 'vitest';

import {
  BUNDLED_CATALOG,
  buildUserProvider,
  parseModelsListResponse,
  type CustomProviderConfig,
  type ProviderView,
} from '@cindy/model-providers';
import {
  LOCAL_PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS,
  LOCAL_PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS,
  isAutoRefreshableCustomProviderView,
} from '../../../shared/providerModelRefresh.js';
import { speechModels } from '../../voice-conversation/models.js';
import { customTranscriptionModels } from '../../voice-input/customTranscriptionModels.js';
import { mergeDiscoveredModelsIntoConfig } from '../custom-provider-store.js';
import { refreshLocalMagpieProviderModels } from '../magpie-provider-refresh.js';
import { createProviderModelRefreshCoordinator } from '../provider-model-auto-refresh.js';

function makeMagpieView(connected = true, id = 'magpie'): ProviderView {
  return {
    id,
    name: 'Magpie',
    source: 'user',
    connected,
    agents: ['pi'],
    routing: {
      pi: {
        upstream: 'http://127.0.0.1:3425/v1',
        catalogPresetId: 'magpie',
        modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
      },
    },
    models: {
      pi: [
        {
          id: 'auto/default',
          name: 'Auto Default',
          discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
        },
      ],
    },
  } as unknown as ProviderView;
}

function makeNonMagpieCustomView(): ProviderView {
  return {
    id: 'my-relay',
    name: 'My Relay',
    source: 'user',
    connected: true,
    agents: ['pi'],
    routing: {
      pi: {
        upstream: 'https://relay.example.com/v1',
      },
    },
    models: {
      pi: [{ id: 'gpt-4o', name: 'GPT-4o' }],
    },
  } as unknown as ProviderView;
}

function makeMagpieConfig(): CustomProviderConfig {
  return {
    id: 'magpie',
    name: 'Magpie',
    auth: { method: 'apiKey' },
    runtimes: {
      'claude-code': {
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
        catalogPresetId: 'magpie',
        models: [
          {
            id: 'auto/default',
            name: 'Auto Default',
            discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
          },
          {
            id: 'stale-model',
            name: 'Stale Model',
            discoveredSource: { kind: 'magpie', providerId: 'openai', label: 'Stale Model · OpenAI' },
          },
        ],
      },
      pi: {
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
        catalogPresetId: 'magpie',
        models: [
          {
            id: 'auto/default',
            name: 'Auto Default',
            discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
          },
          {
            id: 'stale-model',
            name: 'Stale Model',
            discoveredSource: { kind: 'magpie', providerId: 'openai', label: 'Stale Model · OpenAI' },
          },
        ],
      },
    },
  };
}

describe('Magpie zero-polling on-open auto-refresh', () => {
  it('identifies connected Magpie custom providers as auto-refreshable and excludes others', () => {
    expect(isAutoRefreshableCustomProviderView(makeMagpieView(true))).toBe(true);
    expect(isAutoRefreshableCustomProviderView(makeMagpieView(false))).toBe(false);
    expect(isAutoRefreshableCustomProviderView(makeNonMagpieCustomView())).toBe(false);
  });

  it('auto-refreshes Magpie on model-selector-open and providers-open with short cooldown and deduplication', async () => {
    let now = 10_000;
    let resolveInFlight!: () => void;
    const refreshCustomProvider = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [makeMagpieView(true), makeNonMagpieCustomView()],
      refreshProvider: vi.fn(async () => undefined),
      refreshCustomProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const first = coordinator.requestAutoRefresh('model-selector-open');
    const second = coordinator.requestAutoRefresh('providers-open');
    await vi.waitFor(() => {
      expect(refreshCustomProvider).toHaveBeenCalledTimes(1);
    });
    expect(refreshCustomProvider).toHaveBeenCalledWith('magpie');
    resolveInFlight();
    await Promise.all([first, second]);

    now += LOCAL_PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS - 1;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(1);

    refreshCustomProvider.mockImplementation(async () => undefined);
    now += 1;
    await coordinator.requestAutoRefresh('providers-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('applies short failure cooldown and retries on network-restored', async () => {
    let now = 50_000;
    const refreshCustomProvider = vi.fn<() => Promise<void>>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [makeMagpieView(true)],
      refreshProvider: vi.fn(async () => undefined),
      refreshCustomProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(1);

    now += LOCAL_PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS - 500;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(1);

    refreshCustomProvider.mockImplementation(async () => undefined);
    await coordinator.requestAutoRefresh('network-restored');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('does not refresh custom providers on catalog-updated or when explicit builtin providerIds are passed', async () => {
    const refreshCustomProvider = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [makeMagpieView(true)],
      refreshProvider: vi.fn(async () => undefined),
      refreshCustomProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('catalog-updated');
    await coordinator.requestAutoRefresh('startup', ['xd', 'openai', 'xai']);
    expect(refreshCustomProvider).not.toHaveBeenCalled();
  });

  it('deduplicates HTTP fetch across runtimes, prunes deleted models, and skips writes when unchanged', async () => {
    const initialConfig = makeMagpieConfig();
    let storedConfig: CustomProviderConfig = initialConfig;
    const discovered = [
      {
        id: 'auto/default',
        name: 'Auto Default',
        discoveredSource: { kind: 'magpie' as const, providerId: 'magpie', label: 'Auto Default · Magpie' },
      },
      {
        id: 'gpt-5',
        name: 'GPT-5',
        discoveredSource: { kind: 'magpie' as const, providerId: 'openai', label: 'GPT-5 · OpenAI' },
      },
    ];

    const fetchModels = vi.fn(async () => ({ ok: true as const, models: discovered }));
    const updateCustomProviderIfUnchanged = vi.fn(
      async (_id: string, _expected: CustomProviderConfig, next: CustomProviderConfig) => {
        storedConfig = next;
        return true;
      },
    );
    const refreshCatalog = vi.fn(async () => undefined);
    const broadcastChanged = vi.fn();

    const first = await refreshLocalMagpieProviderModels('magpie', {
      getCustomProvider: async () => storedConfig,
      updateCustomProviderIfUnchanged,
      mergeDiscoveredModelsIntoConfig,
      readApiKey: () => 'sk-magpie',
      readHeaders: () => null,
      fetchModels,
      refreshCatalog,
      broadcastChanged,
    });

    expect(first).toEqual({ changed: true });
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(updateCustomProviderIfUnchanged).toHaveBeenCalledTimes(1);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
    expect(storedConfig.runtimes.pi?.models.map((m) => m.id)).toEqual(['auto/default', 'gpt-5']);
    expect(storedConfig.runtimes['claude-code']?.models.map((m) => m.id)).toEqual([
      'auto/default',
      'gpt-5',
    ]);

    const second = await refreshLocalMagpieProviderModels('magpie', {
      getCustomProvider: async () => storedConfig,
      updateCustomProviderIfUnchanged,
      mergeDiscoveredModelsIntoConfig,
      readApiKey: () => 'sk-magpie',
      readHeaders: () => null,
      fetchModels,
      refreshCatalog,
      broadcastChanged,
    });

    expect(second).toEqual({ changed: false });
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(updateCustomProviderIfUnchanged).toHaveBeenCalledTimes(1);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
  });

  it('auto-upgrades legacy pi.modelsUrl to ?kind=all, ingests all 5 kinds on pi, keeps claude-code/codex chat-only, and exposes TTS/STT models', async () => {
    let storedConfig: CustomProviderConfig = {
      id: 'magpie',
      name: 'Magpie',
      auth: { method: 'apiKey' },
      runtimes: {
        'claude-code': {
          baseUrl: 'http://127.0.0.1:3425',
          modelsUrl: 'http://127.0.0.1:3425/v1/models',
          wireProtocol: 'anthropic-messages',
          catalogPresetId: 'magpie',
          models: [],
        },
        codex: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
          wireProtocol: 'openai-responses',
          catalogPresetId: 'magpie',
          models: [],
        },
        pi: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          modelsUrl: 'http://127.0.0.1:3425/v1/models',
          wireProtocol: 'openai-chat',
          imageApi: 'openai-images',
          videoApi: 'openai-videos',
          catalogPresetId: 'magpie',
          models: [],
        },
      },
    };

    const allFiveKinds = parseModelsListResponse({
      object: 'list',
      data: [
        { id: 'auto/default', display_name: 'Auto Default', kind: 'chat', owned_by: 'magpie', magpie_label: 'Auto Default · Magpie' },
        { id: 'openai/gpt-5', display_name: 'GPT-5', kind: 'chat', owned_by: 'openai', magpie_label: 'GPT-5 · OpenAI' },
        { id: 'openai/gpt-image-1', display_name: 'GPT Image 1', kind: 'image', owned_by: 'openai', magpie_label: 'GPT Image 1 · OpenAI' },
        { id: 'openai/sora-2', display_name: 'Sora 2', kind: 'video', owned_by: 'openai', magpie_label: 'Sora 2 · OpenAI' },
        { id: 'openai/tts-1', display_name: 'TTS 1', kind: 'speech', owned_by: 'openai', magpie_label: 'TTS 1 · OpenAI' },
        { id: 'openai/whisper-1', display_name: 'Whisper 1', kind: 'transcription', owned_by: 'openai', magpie_label: 'Whisper 1 · OpenAI' },
      ],
    }, 'http://127.0.0.1:3425/v1/models?kind=all')!;

    const chatOnly = allFiveKinds.filter((model) => !model.discoveredMetadata?.mode || model.discoveredMetadata.mode === 'chat');

    const fetchModels = vi.fn(async (spec: { agent: string; modelsUrl?: string | null }) => {
      if (spec.modelsUrl?.includes('kind=all')) {
        return { ok: true as const, models: allFiveKinds };
      }
      return { ok: true as const, models: chatOnly };
    });

    const result = await refreshLocalMagpieProviderModels('magpie', {
      getCustomProvider: async () => storedConfig,
      updateCustomProviderIfUnchanged: async (_id, _expected, next) => {
        storedConfig = next;
        return true;
      },
      mergeDiscoveredModelsIntoConfig,
      readApiKey: () => 'sk-magpie',
      readHeaders: () => null,
      fetchModels,
      refreshCatalog: vi.fn(async () => undefined),
      broadcastChanged: vi.fn(),
    });

    expect(result).toEqual({ changed: true });
    expect(storedConfig.runtimes.pi?.modelsUrl).toBe('http://127.0.0.1:3425/v1/models?kind=all');
    expect(storedConfig.runtimes['claude-code']?.models.map((m) => m.id)).toEqual([
      'auto/default',
      'openai/gpt-5',
    ]);
    expect(storedConfig.runtimes.codex?.models.map((m) => m.id)).toEqual([
      'auto/default',
      'openai/gpt-5',
    ]);
    expect(storedConfig.runtimes.pi?.models.map((m) => m.id)).toEqual([
      'auto/default',
      'openai/gpt-5',
      'openai/gpt-image-1',
      'openai/sora-2',
      'openai/tts-1',
      'openai/whisper-1',
    ]);

    const provider = buildUserProvider(storedConfig, { presets: BUNDLED_CATALOG.presets });
    expect(provider.imageModels?.map((m) => ({ id: m.id, sourceAgent: m.sourceAgent }))).toEqual([
      { id: 'openai/gpt-image-1', sourceAgent: 'pi' },
    ]);
    expect(provider.videoModels?.map((m) => ({ id: m.id, sourceAgent: m.sourceAgent }))).toEqual([
      { id: 'openai/sora-2', sourceAgent: 'pi' },
    ]);
    expect(provider.audioModels?.map((m) => ({ id: m.id, mode: m.mode, sourceAgent: m.sourceAgent }))).toEqual([
      { id: 'openai/tts-1', mode: 'audio_speech', sourceAgent: 'pi' },
      { id: 'openai/whisper-1', mode: 'audio_transcription', sourceAgent: 'pi' },
    ]);

    const catalog = { ...BUNDLED_CATALOG, providers: [provider] };
    const ttsList = speechModels({
      catalog,
      gatewayAllowed: false,
      disabled: () => false,
      gatewayConnection: () => ({ baseUrl: '', apiKey: '' }),
      readKey: (providerId, agent) => (providerId === 'magpie' && agent === 'pi' ? 'sk-magpie' : null),
    });
    expect(ttsList.map((m) => ({ providerId: m.providerId, id: m.id, agent: m.agent, protocol: m.protocol }))).toEqual([
      { providerId: 'magpie', id: 'openai/tts-1', agent: 'pi', protocol: 'openai' },
    ]);

    const sttList = customTranscriptionModels({
      catalog,
      disabled: () => false,
      readKey: (providerId, agent) => (providerId === 'magpie' && agent === 'pi' ? 'sk-magpie' : null),
    });
    expect(sttList.map((m) => ({ providerId: m.providerId, modelId: m.modelId, agent: m.agent }))).toEqual([
      { providerId: 'magpie', modelId: 'openai/whisper-1', agent: 'pi' },
    ]);
  });
});
