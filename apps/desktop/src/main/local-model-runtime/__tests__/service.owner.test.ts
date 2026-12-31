import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../managedOllamaProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../managedOllamaProvider.js')>();
  return {
    ...actual,
    readManagedOllamaProvider: vi.fn(async () => actual.buildEmptyManagedOllamaProvider()),
    migrateManagedOllamaOnCatalogLoad: vi.fn(async (stillActive) => {
      if (stillActive && !stillActive()) return false;
      return false;
    }),
    upsertManagedOllamaModel: vi.fn(async (_model, _agents, opts) => {
      if (opts?.stillActive && !opts.stillActive()) return { ok: false, code: 'OWNER_CHANGED' };
      return {
        ok: true,
        created: true,
        provider: actual.buildEmptyManagedOllamaProvider(),
      };
    }),
    upsertManagedOllamaModels: vi.fn(async (_entries, opts) => {
      if (opts?.stillActive && !opts.stillActive()) return { ok: false, code: 'OWNER_CHANGED' };
      return {
        ok: true,
        created: false,
        provider: actual.buildEmptyManagedOllamaProvider(),
      };
    }),
  };
});

import { createLocalModelService, OwnerChangedError } from '../service.js';
import {
  markManagedOllamaRemoved,
  readManagedOllamaProvider,
  migrateManagedOllamaOnCatalogLoad,
  upsertManagedOllamaModel,
  upsertManagedOllamaModels,
} from '../managedOllamaProvider.js';
import { createIpcError } from '../../../shared/ipc-errors.js';

function readyFetch(models: string[] = ['gpt-oss:20b']) {
  return async (url: string | URL) => {
    const href = String(url);
    if (href.includes('/api/tags')) {
      return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }));
    }
    return new Response(JSON.stringify({ version: '0.32.14' }));
  };
}

describe('owner change during pull', () => {
  it.each(['qwen3.8:27b', 'qwen3.8:27b-mxfp8', 'qwen3.8:27b-mlx'])(
    'retains client Qwen capabilities after curation withdrawal: %s',
    async (name) => {
      const service = createLocalModelService({
        fetchImpl: readyFetch([name]),
        getLocalCatalog: () => ({ version: 1, models: [], featuredIds: [] }),
      });
      await service.setModelInPicker(name, true);
      expect(vi.mocked(upsertManagedOllamaModel).mock.calls.at(-1)?.[0]).toMatchObject({
        reasoning: true,
        reasoningEfforts: ['xhigh'],
        reasoningDefaultEffort: 'xhigh',
        supportsImageInput: true,
        thinkingToggle: true,
      });
    },
  );
  beforeEach(() => {
    vi.mocked(upsertManagedOllamaModel).mockClear();
    vi.mocked(upsertManagedOllamaModels).mockClear();
    vi.mocked(readManagedOllamaProvider).mockClear();
    vi.mocked(migrateManagedOllamaOnCatalogLoad).mockClear();
  });

  it('does not upsert or import a pull finished after the account switched', async () => {
    const service = createLocalModelService({
      streamPull: async () => undefined,
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async () => undefined,
        remove: async () => null,
        clear: async () => undefined,
      },
      fetchImpl: readyFetch(),
    });

    await expect(
      service.pull('gpt-oss:20b', {
        owner: { dataOwnerId: 'alice', generation: 1 },
        ownerStillActive: () => false,
      }),
    ).rejects.toBeInstanceOf(OwnerChangedError);
    expect(upsertManagedOllamaModel).toHaveBeenCalled();
    expect(await vi.mocked(upsertManagedOllamaModel).mock.results.at(-1)?.value).toMatchObject({
      ok: false,
      code: 'OWNER_CHANGED',
    });

    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    const importedByBob = vi
      .mocked(upsertManagedOllamaModels)
      .mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id));
    expect(importedByBob).not.toContain('gpt-oss:20b');

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'alice', generation: 1 } });
    const importedByAlice = vi
      .mocked(upsertManagedOllamaModels)
      .mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id));
    expect(importedByAlice).toContain('gpt-oss:20b');
  });

  it('does not recreate a deleted managed Ollama provider just by listing tags', async () => {
    vi.mocked(readManagedOllamaProvider).mockResolvedValueOnce(null);
    const service = createLocalModelService({
      fetchImpl: readyFetch(),
    });
    await service.list();
    expect(upsertManagedOllamaModels).not.toHaveBeenCalled();
  });

  it('does not import tags after the account switched during list', async () => {
    const service = createLocalModelService({
      fetchImpl: readyFetch(),
    });
    await service.list({
      owner: { dataOwnerId: 'alice', generation: 1 },
      ownerStillActive: () => false,
    });
    expect(upsertManagedOllamaModels).not.toHaveBeenCalled();
  });

  it('passes the captured owner into legacy migration during list', async () => {
    const service = createLocalModelService({
      fetchImpl: readyFetch(),
    });
    await service.list({
      owner: { dataOwnerId: 'alice', generation: 1 },
      ownerStillActive: () => false,
    });
    expect(migrateManagedOllamaOnCatalogLoad).toHaveBeenCalledWith(expect.any(Function));
    const opts = vi.mocked(migrateManagedOllamaOnCatalogLoad).mock.calls[0]?.[0];
    expect(opts?.()).toBe(false);
  });

  it('preserves pull ownership when account switches while pendingCheckpoint settles before post-pull beforeDispatch', async () => {
    let installedModels: string[] = [];
    let aliceActive = true;
    const checkpointWrite = Promise.withResolvers<void>();
    const pulledDone = Promise.withResolvers<void>();
    const onPullProgress = vi.fn();
    const service = createLocalModelService({
      probePreset: async () => false,
      onPullProgress,
      streamPull: async (name) => {
        installedModels = [name];
        pulledDone.resolve();
      },
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async () => checkpointWrite.promise,
        remove: async () => null,
        clear: async () => undefined,
      },
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.includes('/api/tags')) {
          return new Response(JSON.stringify({ models: installedModels.map((name) => ({ name })) }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
    });

    const pullPromise = service.pull('gpt-oss:20b', {
      owner: { dataOwnerId: 'alice', generation: 1 },
      ownerStillActive: () => aliceActive,
      beforeDispatch: () => {
        if (!aliceActive) {
          throw createIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
        }
      },
    });

    await pulledDone.promise;
    aliceActive = false;

    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    const importedDuringCheckpoint = vi
      .mocked(upsertManagedOllamaModels)
      .mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id));
    expect(importedDuringCheckpoint).not.toContain('gpt-oss:20b');

    checkpointWrite.resolve();
    await expect(pullPromise).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(upsertManagedOllamaModel).not.toHaveBeenCalled();

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    const importedByBob = vi
      .mocked(upsertManagedOllamaModels)
      .mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id));
    expect(importedByBob).not.toContain('gpt-oss:20b');

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'alice', generation: 3 } });
    const importedByAlice = vi
      .mocked(upsertManagedOllamaModels)
      .mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id));
    expect(importedByAlice).toContain('gpt-oss:20b');
  });

  it('preserves pull ownership when account switches during forgetPaused or after streamPull emits success before abort', async () => {
    let installedModels: string[] = [];
    let aliceActive = true;
    const service = createLocalModelService({
      probePreset: async () => false,
      streamPull: async (name) => {
        installedModels = [name];
      },
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async () => undefined,
        remove: async (_name, check) => {
          aliceActive = false;
          check?.();
          return null;
        },
        clear: async () => undefined,
      },
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.includes('/api/tags')) {
          return new Response(JSON.stringify({ models: installedModels.map((name) => ({ name })) }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
    });

    await expect(
      service.pull('gpt-oss:20b', {
        owner: { dataOwnerId: 'alice', generation: 1 },
        ownerStillActive: () => aliceActive,
        beforeDispatch: () => {
          if (!aliceActive) {
            throw createIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).not.toContain('gpt-oss:20b');

    vi.mocked(upsertManagedOllamaModels).mockClear();
    let lateInstalled: string[] = [];
    let lateActive = true;
    const lateAbortService = createLocalModelService({
      probePreset: async () => false,
      streamPull: async (name, onEvent) => {
        onEvent({ status: 'success' });
        lateInstalled = [name];
        lateActive = false;
        throw new Error('aborted');
      },
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async (_progress, _digests, _identity, check) => {
          check?.();
        },
        remove: async () => null,
        clear: async () => undefined,
      },
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.includes('/api/tags')) {
          return new Response(JSON.stringify({ models: lateInstalled.map((name) => ({ name })) }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
    });

    await expect(
      lateAbortService.pull('qwen3.8:27b', {
        owner: { dataOwnerId: 'alice', generation: 1 },
        ownerStillActive: () => lateActive,
        beforeDispatch: () => {
          if (!lateActive) {
            throw createIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    await lateAbortService.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).not.toContain('qwen3.8:27b');

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await lateAbortService.list({ owner: { dataOwnerId: 'alice', generation: 3 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).toContain('qwen3.8:27b');
  });

  it('preserves pull ownership when provider is removed after account switch during describePulledModel', async () => {
    let installedModels: string[] = [];
    let aliceActive = true;
    const service = createLocalModelService({
      probePreset: async () => false,
      streamPull: async (name) => {
        installedModels = [name];
      },
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async () => undefined,
        remove: async () => null,
        clear: async () => undefined,
      },
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.includes('/api/tags')) {
          return new Response(JSON.stringify({ models: installedModels.map((name) => ({ name })) }));
        }
        if (href.includes('/api/show')) {
          aliceActive = false;
          markManagedOllamaRemoved();
          return new Response(JSON.stringify({ model_info: {} }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
    });

    await expect(
      service.pull('gpt-oss:20b', {
        owner: { dataOwnerId: 'alice', generation: 1 },
        ownerStillActive: () => aliceActive,
        beforeDispatch: () => {
          if (!aliceActive) {
            throw createIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).not.toContain('gpt-oss:20b');

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'alice', generation: 3 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).toContain('gpt-oss:20b');
  });

  it('does not hide a pre-existing local tag from another account when alreadyLocal pull exits on beforeDispatch', async () => {
    let aliceActive = true;
    const checkpointWrite = Promise.withResolvers<void>();
    const service = createLocalModelService({
      probePreset: async () => false,
      streamPull: async () => {
        throw new Error('streamPull should not run when alreadyLocal');
      },
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async () => checkpointWrite.promise,
        remove: async () => null,
        clear: async () => undefined,
      },
      fetchImpl: readyFetch(['gpt-oss:20b']),
    });

    const pullPromise = service.pull('gpt-oss:20b', {
      owner: { dataOwnerId: 'alice', generation: 1 },
      ownerStillActive: () => aliceActive,
      beforeDispatch: () => {
        if (!aliceActive) {
          throw createIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
        }
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    aliceActive = false;

    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).toContain('gpt-oss:20b');

    checkpointWrite.resolve();
    await expect(pullPromise).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).toContain('gpt-oss:20b');
  });

  it('preserves pull ownership when account switches while pendingCheckpoint settles after a post-success stream error', async () => {
    let installedModels: string[] = [];
    let aliceActive = true;
    const checkpointWrite = Promise.withResolvers<void>();
    const errorThrown = Promise.withResolvers<void>();
    const service = createLocalModelService({
      probePreset: async () => false,
      streamPull: async (name, onEvent) => {
        onEvent({ status: 'success' });
        installedModels = [name];
        errorThrown.resolve();
        throw new Error('ollama pull interrupted');
      },
      pausedPullStore: {
        read: async () => null,
        readSync: () => null,
        readAll: async () => [],
        readAllSync: () => [],
        write: async () => checkpointWrite.promise,
        remove: async () => null,
        clear: async () => undefined,
      },
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.includes('/api/tags')) {
          return new Response(JSON.stringify({ models: installedModels.map((name) => ({ name })) }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
    });

    const pullPromise = service.pull('qwen3.8:27b', {
      owner: { dataOwnerId: 'alice', generation: 1 },
      ownerStillActive: () => aliceActive,
    });

    await errorThrown.promise;
    await Promise.resolve();
    await Promise.resolve();
    aliceActive = false;
    checkpointWrite.resolve();

    await expect(pullPromise).rejects.toThrow('ollama pull interrupted');

    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).not.toContain('qwen3.8:27b');

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'alice', generation: 3 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).toContain('qwen3.8:27b');
  });

  it('clears stale unclaimed ownership when another account freshly downloads the model after removal', async () => {
    let installedModels: string[] = [];
    let aliceActive = true;
    let firstShow = true;
    type PausedPullStore = NonNullable<NonNullable<Parameters<typeof createLocalModelService>[0]>['pausedPullStore']>;
    type PausedRecord = NonNullable<ReturnType<PausedPullStore['readSync']>>;
    const checkpoints = new Map<string, PausedRecord>();
    const service = createLocalModelService({
      probePreset: async () => false,
      streamPull: async (name) => {
        installedModels = [name];
      },
      pausedPullStore: {
        read: async (name) => (name ? checkpoints.get(name) : checkpoints.values().next().value) ?? null,
        readSync: (name) => (name ? checkpoints.get(name) : checkpoints.values().next().value) ?? null,
        readAll: async () => [...checkpoints.values()],
        readAllSync: () => [...checkpoints.values()],
        write: async (progress, digests, identity, check) => {
          check?.();
          checkpoints.set(progress.name, {
            name: progress.name,
            completed: progress.completed,
            total: progress.total,
            percent: progress.percent,
            digests: [...digests],
            updatedAt: Date.now(),
            ...(identity ? { identity } : {}),
          });
        },
        remove: async (name, check) => {
          check?.();
          const existing = checkpoints.get(name) ?? null;
          checkpoints.delete(name);
          return existing;
        },
        clear: async () => {
          checkpoints.clear();
        },
      },
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.includes('/api/tags')) {
          return new Response(JSON.stringify({ models: installedModels.map((name) => ({ name })) }));
        }
        if (href.includes('/api/show')) {
          if (firstShow) {
            firstShow = false;
            aliceActive = false;
          }
          return new Response(JSON.stringify({ model_info: {} }));
        }
        return new Response(JSON.stringify({ version: '0.32.14' }));
      },
    });

    await expect(
      service.pull('gpt-oss:20b', {
        owner: { dataOwnerId: 'alice', generation: 1 },
        ownerStillActive: () => aliceActive,
        beforeDispatch: () => {
          if (!aliceActive) {
            throw createIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
          }
        },
      }),
    ).rejects.toBeInstanceOf(OwnerChangedError);

    expect(checkpoints.size).toBe(0);
    await expect(
      service.pull('gpt-oss:20b', {
        owner: { dataOwnerId: 'dave', generation: 4 },
        ownerStillActive: () => false,
      }),
    ).rejects.toBeInstanceOf(OwnerChangedError);

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'dave', generation: 4 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).not.toContain('gpt-oss:20b');

    await service.pull('gpt-oss:20b', {
      owner: { dataOwnerId: 'bob', generation: 2 },
      ownerStillActive: () => true,
      beforeDispatch: () => undefined,
    });

    vi.mocked(readManagedOllamaProvider).mockResolvedValueOnce({
      ...(await readManagedOllamaProvider())!,
      runtimes: {
        pi: {
          models: [{ id: 'gpt-oss:20b', name: 'gpt-oss:20b' }],
        },
      },
    } as Awaited<ReturnType<typeof readManagedOllamaProvider>>);
    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(vi.mocked(upsertManagedOllamaModels).mock.calls.at(-1)?.[1]?.retainCanonicalIds?.has('gpt-oss:20b')).toBe(true);

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'charlie', generation: 3 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).not.toContain('gpt-oss:20b');

    installedModels = [];
    await service.pull('gpt-oss:20b', {
      owner: { dataOwnerId: 'bob', generation: 2 },
      ownerStillActive: () => true,
      beforeDispatch: () => undefined,
    });

    vi.mocked(upsertManagedOllamaModels).mockClear();
    await service.list({ owner: { dataOwnerId: 'bob', generation: 2 } });
    expect(
      vi.mocked(upsertManagedOllamaModels).mock.calls.flatMap(([entries]) => entries.map((entry) => entry.model.id)),
    ).toContain('gpt-oss:20b');
  });
});
