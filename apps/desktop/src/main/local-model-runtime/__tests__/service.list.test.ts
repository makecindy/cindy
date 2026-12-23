import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomProviderConfig } from '@cindy/model-providers';

vi.mock('../../maker-host/custom-provider-store.js', () => ({
  createCustomProvider: vi.fn(),
  getCustomProvider: vi.fn(),
  updateCustomProvider: vi.fn(),
}));
vi.mock('../localConnectDetect.js', () => ({ detectLocalConnectPresets: async () => [] }));

import { getCustomProvider, updateCustomProvider } from '../../maker-host/custom-provider-store.js';
import {
  buildEmptyManagedOllamaProvider,
  upsertManagedOllamaModels,
} from '../managedOllamaProvider.js';
import { createLocalModelService } from '../service.js';

describe('Ollama list refresh convergence', () => {
  let provider: CustomProviderConfig;
  let thinking: unknown;
  let showFailed: boolean;
  let toolsSupported: boolean;
  let tagsFail: boolean;
  let offline: boolean;
  const model = 'test-tools:latest';
  const pausedPullStore = {
    read: async () => null,
    readSync: () => null,
    readAll: async () => [],
    readAllSync: () => [],
    write: async () => undefined,
    remove: async () => null,
    clear: async () => undefined,
  };
  const makeService = () =>
    createLocalModelService({
      gpuMemory: async () => undefined,
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 128 * 1024 ** 3,
      pausedPullStore,
      fetchImpl: async (url) => {
        if (offline) throw new TypeError('fetch failed');
        if (String(url).endsWith('/api/tags')) {
          if (tagsFail) throw new Error('temporarily unavailable');
          return new Response(JSON.stringify({ models: [{ name: model, size: 1024 }] }));
        }
        if (String(url).endsWith('/api/show')) {
          if (showFailed) throw new Error('show unavailable');
          return new Response(JSON.stringify({ thinking, capabilities: toolsSupported ? ['tools'] : [] }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
      streamPull: async (_name, _onEvent, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    provider = buildEmptyManagedOllamaProvider();
    toolsSupported = true;
    thinking = undefined;
    showFailed = false;
    tagsFail = false;
    offline = false;
    vi.mocked(getCustomProvider).mockImplementation(async () => provider);
    vi.mocked(updateCustomProvider).mockImplementation(async (_id, next) => {
      const reorder = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(reorder);
        if (value && typeof value === 'object') {
          return Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, reorder(item)]),
          );
        }
        return value;
      };
      provider = reorder(next) as CustomProviderConfig;
      return provider;
    });
  });

  it('keeps declared reasoning through a temporary show failure and accepts an explicit removal', async () => {
    const service = makeService();
    thinking = { values: ['low', 'high'], default: 'high' };
    await service.list();
    expect(provider.runtimes.codex?.models[0]).toMatchObject({ reasoningEfforts: ['low', 'high'], reasoningDefaultEffort: 'high' });
    showFailed = true;
    expect((await service.list()).catalogDirty).toBe(false);
    expect(provider.runtimes.pi?.models[0]?.reasoningEfforts).toEqual(['low', 'high']);
    showFailed = false;
    thinking = { values: [false] };
    await service.list();
    expect(provider.runtimes.pi?.models[0]?.discoveredMetadata?.supportsReasoning).toBe(false);
    expect(provider.runtimes.codex?.models[0]?.reasoningEfforts).toBeUndefined();
  });

  it('settles after one import instead of broadcasting changes forever', async () => {
    const service = makeService();
    expect((await service.list()).catalogDirty).toBe(true);
    vi.mocked(updateCustomProvider).mockClear();
    for (let i = 0; i < 3; i++) {
      const result = await service.list();
      expect(result.catalogDirty).toBe(false);
      expect(result.memoryGb).toBe(128);
      expect(provider.runtimes.codex?.models.map((entry) => entry.id)).toEqual([model]);
    }
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });

  it('keeps coding models and hardware information stable during a pull', async () => {
    const service = makeService();
    await service.list();
    const pull = service.pull('another-model:latest').catch(() => undefined);
    try {
      await vi.waitFor(() => expect(service.activePulls()).toHaveLength(1));
      vi.mocked(updateCustomProvider).mockClear();
      for (let i = 0; i < 3; i++) {
        const result = await service.list();
        expect(result.status.kind).toBe('pulling');
        expect(result.catalogDirty).toBe(false);
        expect(result.memoryGb).toBe(128);
        expect(result.pulls[0]?.name).toBe('another-model:latest');
      }
      expect(updateCustomProvider).not.toHaveBeenCalled();
    } finally {
      await service.abortPull('pause', 'another-model:latest');
      await pull;
    }
  });

  it('retains projections on tags failure, but applies a real capabilities change once', async () => {
    const service = makeService();
    await service.list();
    vi.mocked(updateCustomProvider).mockClear();
    tagsFail = true;
    expect((await service.list()).catalogDirty).toBe(false);
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(provider.runtimes.codex?.models).toHaveLength(1);
    tagsFail = false;
    toolsSupported = false;
    expect((await service.list()).catalogDirty).toBe(true);
    expect(provider.runtimes.codex?.models).toHaveLength(0);
    expect((await service.list()).catalogDirty).toBe(false);
    expect(updateCustomProvider).toHaveBeenCalledTimes(1);
  });

  it.each(['offline', 'tags failure'])(
    'keeps legacy models Pi-only during %s until capabilities are known',
    async (failure) => {
      const legacyModel = { id: model, name: 'Existing model', contextWindow: 32_768 };
      provider.runtimes = {
        pi: { ...provider.runtimes.pi!, models: [legacyModel] },
      };
      offline = failure === 'offline';
      tagsFail = failure === 'tags failure';
      const service = makeService();
      expect((await service.list()).catalogDirty).toBe(true);
      expect(provider.runtimes.pi?.models).toEqual([legacyModel]);
      expect(provider.runtimes['claude-code']?.models).toEqual([]);
      expect(provider.runtimes.codex?.models).toEqual([]);
      expect((await service.list()).catalogDirty).toBe(false);
      expect(updateCustomProvider).toHaveBeenCalledTimes(1);

      offline = false;
      tagsFail = false;
      toolsSupported = false;
      await service.list();
      expect(provider.runtimes.pi?.models.map((entry) => entry.id)).toEqual([model]);
      expect(provider.runtimes['claude-code']?.models).toEqual([]);
      expect(provider.runtimes.codex?.models).toEqual([]);
      toolsSupported = true;
      expect((await service.list()).catalogDirty).toBe(true);
      expect(provider.runtimes['claude-code']?.models.map((entry) => entry.id)).toEqual([model]);
      expect(provider.runtimes.codex?.models.map((entry) => entry.id)).toEqual([model]);
      expect((await service.list()).catalogDirty).toBe(false);
    },
  );

  it('reports a legacy migration even if the subsequent upsert is unchanged', async () => {
    provider.runtimes = { pi: provider.runtimes.pi! };
    expect(await upsertManagedOllamaModels([])).toMatchObject({ ok: true, changed: true });
    expect(await upsertManagedOllamaModels([])).toMatchObject({ ok: true, changed: false });
  });

  it.each(['offline', 'tags failure'])(
    'repairs old names once during %s and retains the saved model across service restarts',
    async (failure) => {
      const id = 'hf.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF:Q4_K_M';
      const saved = { id, name: id, contextWindow: 65_536, defaultEnabled: false };
      provider.runtimes.pi!.models = [saved];
      provider.runtimes.codex!.models = [{ ...saved, name: 'My coding model' }];
      offline = failure === 'offline';
      tagsFail = failure === 'tags failure';

      expect((await makeService().list()).catalogDirty).toBe(true);
      expect(provider.runtimes.pi!.models).toEqual([
        { ...saved, name: 'Ornith 1.5 35B A3B (Q4_K_M)' },
      ]);
      expect(provider.runtimes.codex!.models).toEqual([{ ...saved, name: 'My coding model' }]);
      expect(provider.runtimes['claude-code']!.models).toEqual([]);
      const persisted = structuredClone(provider);
      expect((await makeService().list()).catalogDirty).toBe(false);
      expect(provider).toEqual(persisted);
      expect(updateCustomProvider).toHaveBeenCalledTimes(1);
    },
  );
});

describe('Ollama recommendations on NVIDIA unified memory', () => {
  it('recommends by the probed default VRAM and reports the basis', async () => {
    const gpuMemory = vi.fn(async () => ({
      kind: 'nvidia-unified' as const,
      name: 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)',
      dedicatedBytes: 64000 * 1024 ** 2,
    }));
    const service = createLocalModelService({
      platform: 'win32',
      arch: 'arm64',
      totalmem: () => Math.round(63.6 * 1024 ** 3),
      gpuMemory,
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const result = await service.list();
    expect(gpuMemory).toHaveBeenCalled();
    expect(result.memoryGb).toBe(64);
    expect(result.hardware).toEqual({
      kind: 'nvidia-unified',
      gpuName: 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)',
      dedicatedGb: 62.5,
      systemGb: 64,
      overflowGb: 128,
    });
    expect(result.featured[0]?.libraryName).toBe('qwen3.8:27b');
    expect(service.recommend()?.id).toBe('qwen3.8:27b');
  });

  it('keeps the system-memory basis when the probe fails', async () => {
    const service = createLocalModelService({
      platform: 'win32',
      arch: 'arm64',
      totalmem: () => Math.round(63.6 * 1024 ** 3),
      gpuMemory: async () => {
        throw new Error('nvidia-smi unavailable');
      },
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const result = await service.list();
    expect(result.memoryGb).toBe(63);
    expect(result).not.toHaveProperty('hardware');
  });
});
