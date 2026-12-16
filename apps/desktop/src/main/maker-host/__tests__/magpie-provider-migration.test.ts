import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_CATALOG,
  buildUserProvider,
  parseModelsListResponse,
  type AgentKind,
  type CustomProviderConfig,
} from '@cindy/model-providers';
import { encodeCatalogModelPin } from '../../../shared/catalogModelPin.js';
import { manageProviderConnection } from '../../app-settings/connections.js';
import {
  createProviderImportDraftFromFile,
  previewProviderImport,
} from '../../provider-import/providerImport.js';
import { mergeDiscoveredModelsIntoConfig } from '../custom-provider-store.js';
import { migrateLegacyMagpieProviderId } from '../magpie-provider-migration.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-magpie-m1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Magpie M1 migration, reconnect, and authoritative order', () => {
  it('migrates legacy magpie-<hash> to canonical magpie without losing prefs or secrets and is idempotent', async () => {
    const ownerRoot = makeTempDir();
    const oldId = 'magpie-3bbf8227';

    fs.writeFileSync(
      path.join(ownerRoot, 'model-disable-prefs.json'),
      JSON.stringify({
        disabledModels: {
          [`${oldId}:openai/gpt-5`]: true,
          'openai:gpt-4o': true,
        },
        disabledProviders: { [oldId]: true },
        hiddenProviders: { [oldId]: true },
      }),
    );
    fs.writeFileSync(
      path.join(ownerRoot, 'provider-order-prefs.json'),
      JSON.stringify({ providerOrder: ['xd', oldId, 'openai'] }),
    );
    fs.writeFileSync(
      path.join(ownerRoot, 'model-groups.json'),
      JSON.stringify({
        routes: [
          {
            id: 'coding',
            candidates: [{ agentKind: 'pi', providerId: oldId, model: 'auto/coding' }],
          },
        ],
        sourceRoutes: [
          {
            id: 'default',
            sources: [{ providerId: oldId }],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(ownerRoot, 'auxiliary-model-settings.json'),
      JSON.stringify({
        models: [
          encodeCatalogModelPin({ providerId: oldId, agentKind: 'pi', model: 'auto/fast' }),
          encodeCatalogModelPin({ providerId: 'openai', agentKind: 'codex', model: 'gpt-5' }),
        ],
      }),
    );

    const providers = new Map<string, CustomProviderConfig>([
      [
        oldId,
        {
          id: oldId,
          name: 'Magpie',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'http://127.0.0.1:3425/v1',
              wireProtocol: 'openai-chat',
              models: [{ id: 'auto/fast', name: 'Auto Fast' }],
            },
          },
        },
      ],
    ]);
    const secrets = new Map<string, string>([[`${oldId}:pi`, 'magpie-secret-token']]);

    const deps = {
      ownerRoot,
      listProviders: async () => [...providers.values()],
      saveProvider: async (config: CustomProviderConfig) => {
        providers.set(config.id, config);
      },
      deleteProvider: async (id: string) => {
        providers.delete(id);
      },
      readSecret: async (id: string, agent: AgentKind) => secrets.get(`${id}:${agent}`) ?? null,
      writeSecret: async (id: string, agent: AgentKind, value: string) => {
        secrets.set(`${id}:${agent}`, value);
      },
      deleteSecret: async (id: string, agent: AgentKind) => {
        secrets.delete(`${id}:${agent}`);
      },
    };

    const first = await migrateLegacyMagpieProviderId(deps);
    expect(first).toEqual({
      migrated: true,
      fromId: oldId,
      toId: 'magpie',
      remappedFiles: [
        'model-disable-prefs.json',
        'provider-order-prefs.json',
        'model-groups.json',
        'auxiliary-model-settings.json',
      ],
    });
    expect(providers.has(oldId)).toBe(false);
    expect(providers.get('magpie')?.runtimes.pi?.catalogPresetId).toBe('magpie');
    expect(secrets.get('magpie:pi')).toBe('magpie-secret-token');
    expect(secrets.has(`${oldId}:pi`)).toBe(false);

    expect(JSON.parse(fs.readFileSync(path.join(ownerRoot, 'model-disable-prefs.json'), 'utf8'))).toEqual({
      disabledModels: { 'magpie:openai/gpt-5': true, 'openai:gpt-4o': true },
      disabledProviders: { magpie: true },
      hiddenProviders: { magpie: true },
    });
    expect(JSON.parse(fs.readFileSync(path.join(ownerRoot, 'provider-order-prefs.json'), 'utf8'))).toEqual({
      providerOrder: ['xd', 'magpie', 'openai'],
    });
    expect(JSON.parse(fs.readFileSync(path.join(ownerRoot, 'model-groups.json'), 'utf8'))).toEqual({
      routes: [
        {
          id: 'coding',
          candidates: [{ agentKind: 'pi', providerId: 'magpie', model: 'auto/coding' }],
        },
      ],
      sourceRoutes: [
        {
          id: 'default',
          sources: [{ providerId: 'magpie' }],
        },
      ],
    });
    expect(JSON.parse(fs.readFileSync(path.join(ownerRoot, 'auxiliary-model-settings.json'), 'utf8'))).toEqual({
      models: [
        encodeCatalogModelPin({ providerId: 'magpie', agentKind: 'pi', model: 'auto/fast' }),
        encodeCatalogModelPin({ providerId: 'openai', agentKind: 'codex', model: 'gpt-5' }),
      ],
    });

    const second = await migrateLegacyMagpieProviderId(deps);
    expect(second).toEqual({ migrated: false, toId: 'magpie', remappedFiles: [] });
  });

  it('remaps orphan legacy magpie-<oldHash> references when canonical magpie already exists', async () => {
    const ownerRoot = makeTempDir();
    fs.writeFileSync(
      path.join(ownerRoot, 'model-disable-prefs.json'),
      JSON.stringify({
        disabledModels: {
          'magpie-be106f7f:openai/old-hidden': true,
          'magpie:openai/already-hidden': true,
        },
      }),
    );

    const result = await migrateLegacyMagpieProviderId({
      ownerRoot,
      listProviders: async () => [
        {
          id: 'magpie',
          name: 'Magpie',
          runtimes: {
            pi: {
              catalogPresetId: 'magpie',
              baseUrl: 'http://127.0.0.1:3425/v1',
              wireProtocol: 'openai-chat',
              models: [],
            },
          },
        },
      ],
      saveProvider: async () => {},
      deleteProvider: async () => {},
      remapOrphanLegacyIds: ['magpie-be106f7f'],
    });

    expect(result).toEqual({
      migrated: true,
      toId: 'magpie',
      remappedFiles: ['model-disable-prefs.json'],
    });
    expect(JSON.parse(fs.readFileSync(path.join(ownerRoot, 'model-disable-prefs.json'), 'utf8'))).toEqual({
      disabledModels: {
        'magpie:openai/old-hidden': true,
        'magpie:openai/already-hidden': true,
      },
    });
  });

  it('reconciles Magpie models in exact upstream order and prunes deleted models via mergeDiscoveredModelsIntoConfig', () => {
    const config: CustomProviderConfig = {
      id: 'magpie',
      name: 'Magpie',
      runtimes: {
        pi: {
          catalogPresetId: 'magpie',
          baseUrl: 'http://127.0.0.1:3425/v1',
          wireProtocol: 'openai-chat',
          models: [
            { id: 'removed/model', name: 'Removed', discoveredMetadata: { mode: 'chat' } },
            { id: 'keep/second', name: 'Keep Second', defaultEnabled: false, discoveredMetadata: { mode: 'chat' } },
          ],
        },
      },
    };
    const discovered = parseModelsListResponse({
      data: [
        { id: 'new/first', display_name: 'New First', owned_by: 'a', magpie_label: 'New First · a', kind: 'chat' },
        { id: 'keep/second', display_name: 'Keep Second', owned_by: 'b', magpie_label: 'Keep Second · b', kind: 'chat' },
      ],
    })!;

    const updated = mergeDiscoveredModelsIntoConfig(config, 'pi', discovered);
    expect(updated?.runtimes.pi?.models.map((m) => m.id)).toEqual(['new/first', 'keep/second']);
    expect(updated?.runtimes.pi?.models.find((m) => m.id === 'keep/second')?.defaultEnabled).toBe(false);
  });

  it('uses canonical magpie ID and idempotent in-place update in manageProviderConnection', async () => {
    let stored: CustomProviderConfig | null = null;
    const createSpy = vi.fn(async (cfg: CustomProviderConfig) => {
      stored = cfg;
      return { ok: true as const };
    });
    const updateSpy = vi.fn(async (_prev: CustomProviderConfig, _keys: unknown, _guard: unknown, mutate: (c: CustomProviderConfig) => CustomProviderConfig) => {
      stored = mutate(stored!);
      return { ok: true as const };
    });
    const api = {
      presets: () => BUNDLED_CATALOG.presets ?? [],
      get: async (id: string) => (stored?.id === id ? stored : null),
      checkHostChange: () => 0,
      create: createSpy,
      update: updateSpy,
      remove: vi.fn(),
      test: vi.fn(),
      fetch: vi.fn(),
    } as unknown as Parameters<typeof manageProviderConnection>[1];

    const first = await manageProviderConnection(
      { action: 'create', presetId: 'magpie', name: 'Magpie' } as Parameters<typeof manageProviderConnection>[0],
      api,
      async () => {},
      async () => 'key-1',
    );
    expect(first).toMatchObject({ ok: true, saved: true, providerId: 'magpie' });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(stored!.id).toBe('magpie');
    stored!.runtimes.pi!.models = [{ id: 'auto/default', name: 'Auto Default' }];

    const second = await manageProviderConnection(
      { action: 'create', presetId: 'magpie', name: 'Magpie' } as Parameters<typeof manageProviderConnection>[0],
      api,
      async () => {},
      async () => 'key-2',
    );
    expect(second).toMatchObject({ ok: true, saved: true, providerId: 'magpie' });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(stored!.runtimes.pi?.models.map((m) => m.id)).toEqual(['auto/default']);
  });

  it('resolves magpie preset import to canonical ID and updates existing Magpie connection in place', () => {
    const scope = { dataOwnerId: 'owner-1', generation: 1 };
    const firstImportId = createProviderImportDraftFromFile(
      Buffer.from(
        JSON.stringify({
          kind: 'preset',
          preset: 'magpie',
          apiKey: 'secret-key-1',
        }),
      ),
      scope,
    );
    const firstPreview = previewProviderImport(firstImportId, scope, [], undefined, BUNDLED_CATALOG.presets);
    expect(firstPreview).toMatchObject({ action: 'create', providerId: 'magpie' });

    const existing = {
      ...buildUserProvider(
        {
          id: 'magpie',
          name: 'Magpie',
          auth: { method: 'apiKey' },
          runtimes: {
            'claude-code': {
              catalogPresetId: 'magpie',
              baseUrl: 'http://127.0.0.1:3425',
              wireProtocol: 'anthropic-messages',
              models: [],
            },
            codex: {
              catalogPresetId: 'magpie',
              baseUrl: 'http://127.0.0.1:3425/v1',
              wireProtocol: 'openai-responses',
              models: [],
            },
            pi: {
              catalogPresetId: 'magpie',
              baseUrl: 'http://127.0.0.1:3425/v1',
              wireProtocol: 'openai-chat',
              models: [],
            },
          },
        },
        { presets: BUNDLED_CATALOG.presets },
      ),
      connected: true,
    };

    const secondImportId = createProviderImportDraftFromFile(
      Buffer.from(
        JSON.stringify({
          kind: 'preset',
          preset: 'magpie',
          apiKey: 'secret-key-2',
        }),
      ),
      scope,
    );
    const secondPreview = previewProviderImport(
      secondImportId,
      scope,
      [existing],
      undefined,
      BUNDLED_CATALOG.presets,
    );
    expect(secondPreview).toMatchObject({ action: 'update', providerId: 'magpie' });
  });

  it('upgrades legacy pi.modelsUrl without ?kind=all on already-canonical magpie provider', async () => {
    const ownerRoot = makeTempDir();
    let stored: CustomProviderConfig = {
      id: 'magpie',
      name: 'Magpie',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          catalogPresetId: 'magpie',
          baseUrl: 'http://127.0.0.1:3425/v1',
          modelsUrl: 'http://127.0.0.1:3425/v1/models',
          wireProtocol: 'openai-chat',
          imageApi: 'openai-images',
          videoApi: 'openai-videos',
          models: [],
        },
      },
    };
    const updateProvider = vi.fn(async (next: CustomProviderConfig) => {
      stored = next;
    });

    const first = await migrateLegacyMagpieProviderId({
      ownerRoot,
      listProviders: async () => [stored],
      saveProvider: async () => {},
      updateProvider,
      deleteProvider: async () => {},
    });

    expect(first).toEqual({ migrated: true, toId: 'magpie', remappedFiles: [] });
    expect(updateProvider).toHaveBeenCalledTimes(1);
    expect(stored.runtimes.pi?.modelsUrl).toBe('http://127.0.0.1:3425/v1/models?kind=all');

    const second = await migrateLegacyMagpieProviderId({
      ownerRoot,
      listProviders: async () => [stored],
      saveProvider: async () => {},
      updateProvider,
      deleteProvider: async () => {},
    });

    expect(second).toEqual({ migrated: false, toId: 'magpie', remappedFiles: [] });
    expect(updateProvider).toHaveBeenCalledTimes(1);
  });
});
