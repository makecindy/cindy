import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { createDbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import {
  clearCodexAccountUltrafast,
  createCustomProvider,
  deleteCustomProvider,
  getCustomProvider,
  listCustomProviders,
  mergeDiscoveredModelsIntoConfig,
  renameCustomProvider,
  revokeCodexAccountUltrafast,
  updateCustomProvider,
  updateCustomProviderIfUnchanged,
  validateCustomProviderConfig,
} from '../custom-provider-store.js';
import { buildUserProvider, isAgentSelectableModel, mergeDiscoveredRuntimeModels, parseModelsListResponse,
  BUNDLED_CATALOG, type CustomProviderConfig } from '@cindy/model-providers';
import { mapCodexAppServerModelsToCatalog } from '../codex-model-discovery.js';

import { collectModelDiscoveryPagesWithStatus } from '../model-discovery-pages.js';
import { applyImageLimits, imageLimitFields } from '../../../renderer/components/settings/requestImageLimits.js';
import { appendDiscoveredCustomProviderModels } from '../../../renderer/lib/customProviders.js';

const CREATE_SQL = `
  CREATE TABLE custom_providers (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    runtimes TEXT NOT NULL DEFAULT '{}',
    auth TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_custom_providers_sort_order ON custom_providers (sort_order);
`;

const valid: CustomProviderConfig = {
  id: 'openrouter',
  name: 'OpenRouter',
  runtimes: {
    codex: {
      baseUrl: 'https://openrouter.ai/api/v1',
      models: [{ id: 'meta/llama-4', name: 'Llama 4' }],
    },
  },
};

let raw: Database.Database | null = null;
let client: DbClient | null = null;

function mountDb(filename = ':memory:', initialize = true): void {
  const dbHandle = new Database(filename);
  if (initialize) dbHandle.exec(CREATE_SQL);
  raw = dbHandle;
  client = {
    query: async <T = unknown>(sql: string, params: unknown[] = []) =>
      dbHandle.prepare(sql).all(...params) as T[],
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
      dbHandle.prepare(sql).get(...params) as T | undefined,
    exec: async (sql, params = []) => dbHandle.prepare(sql).run(...params),
    tx: async () => {
      throw new Error('tx not used');
    },
    drizzle: drizzle(dbHandle, { schema }),
    vecAvailable: false,
    dispose: async () => {},
  };
  setCurrentDbClient(client, 'test-user');
}

afterEach(() => {
  if (client) clearCurrentDbClient(client);
  raw?.close();
  client = null;
  raw = null;
});

describe('custom provider updates through the runtime database proxy', () => {
  it('persists image limits across engines and restart, clears overrides and rejects invalid margins', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'image-limits-'));
    const file = join(directory, 'fixture.db');
    try {
      mountDb(file);
      const config = structuredClone(valid);
      config.runtimes.codex!.models.push({ id: 'other', name: 'Other' });
      config.runtimes.pi = { ...structuredClone(config.runtimes.codex!), wireProtocol: 'openai-chat' };
      const fields = imageLimitFields(config);
      fields.set('', { max: '50', margin: '5' });
      fields.set('other', { max: '12', margin: '' });
      expect(applyImageLimits(config.runtimes, fields)).toBeUndefined();
      await createCustomProvider(config);
      clearCurrentDbClient(client!);
      raw!.close(); raw = null; client = null;
      mountDb(file, false);
      const restored = (await getCustomProvider(config.id))!;
      for (const agent of ['pi', 'codex'] as const) {
        expect(buildUserProvider(restored).models[agent]!.map(model => model.requestImageLimit)).toEqual([
          { maxImages: 50, safetyMargin: 5 }, { maxImages: 12, safetyMargin: 0 },
        ]);
      }
      expect(buildUserProvider(valid).models.codex![0].requestImageLimit).toBeUndefined();
      const edited = imageLimitFields(restored);
      edited.delete('other');
      applyImageLimits(restored.runtimes, edited);
      await updateCustomProvider(restored.id, restored);
      expect(buildUserProvider((await getCustomProvider(config.id))!).models.pi![1].requestImageLimit)
        .toEqual({ maxImages: 50, safetyMargin: 5 });
      for (const [max, margin] of [['', '2'], ['1', '1'], ['-1', '0'], ['1.5', '0'], ['9007199254740992', '0']]) {
        edited.set('', { max, margin });
        expect(applyImageLimits(restored.runtimes, edited)).toEqual({ invalid: '' });
        restored.runtimes.pi!.requestImageLimit = { maxImages: Number(max), safetyMargin: Number(margin) };
        expect(validateCustomProviderConfig(restored).ok).toBe(false);
      }
    } finally {
      if (client) clearCurrentDbClient(client);
      raw?.close(); raw = null; client = null;
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each(['settings', 'login'] as const)('keeps confirmed image output across incomplete %s refreshes until the image catalog withdraws it', async (entry) => {
    mountDb();
    const base = 'https://openrouter.ai/api/v1';
    const catalogUrl = base + '/models';
    const ids = ['fixture/prism', 'fixture/paper', 'fixture/new', 'fixture/text'];
    const providerId = 'fixture-router';
    const row = (id: string, output: string[], price = 0) => ({
      id,
      architecture: { input_modalities: ['text'], output_modalities: output },
      pricing: { prompt: String(price / 1_000_000) },
    });
    await createCustomProvider({
      id: providerId,
      name: 'Router',
      ...(entry === 'login' && { auth: { method: 'oauth' as const, oauth: {
        authorizeUrl: 'https://login.example/authorize', tokenUrl: 'https://login.example/token',
        clientId: 'test', scopes: '',
      } } }),
      runtimes: { pi: {
        baseUrl: base, wireProtocol: 'openai-chat',
        models: [{ id: ids[1], name: 'Paper', defaultEnabled: false }],
      } },
    });

    const refresh = async (phase: 'initial' | 'linked' | 'conflict' | 'timeout' | 'unfiltered' | 'error' | 'partial' | 'empty' | 'removed' | 'flagged', price: number) => {
      const ordinary = { data: ids.map(id => row(id, ['text'], price)) };
      const catalog = await collectModelDiscoveryPagesWithStatus(ordinary, catalogUrl, async url => {
        if (url.endsWith('=speech')) {
          if (phase === 'empty') throw new Error('speech timeout');
          return { data: [] };
        }
        if (phase === 'timeout' || url.endsWith('cursor=next')) throw new Error('image timeout');
        if (phase === 'partial') return { data: [row(ids[2], ['image'])], next_cursor: 'next' };
        if (phase === 'unfiltered') return ordinary;
        if (phase === 'error') return { error: { code: 503 }, data: [] };
        if (phase === 'flagged') return { data: [row(ids[2], ['image'])], error: false };
        if (phase === 'removed') return { data: [row(ids[1], ['image'])] };
        if (phase === 'linked' || phase === 'conflict') {
          const query = new URL(url).searchParams;
          if (query.get('output_modalities') !== 'image') return ordinary;
          if (query.has('page')) return { data: [row(ids[0], ['image'])] };
          const next = phase === 'linked' ? '?page=2' : '?output_modalities=text&page=2';
          return { data: [row(ids[1], ['image'])], links: { next } };
        }
        return { data: phase === 'initial' ? ids.slice(0, 2).map(id => row(id, ['image'])) : [] };
      });
      const current = (await getCustomProvider(providerId))!;
      const runtime = current.runtimes.pi!;
      const next = entry === 'login'
        ? mergeDiscoveredModelsIntoConfig(current, 'pi', catalog.models!)!
        : { ...current, runtimes: { pi: {
          ...runtime, models: appendDiscoveredCustomProviderModels(runtime.models, catalog.models!, catalogUrl).models,
        } } };
      expect(await updateCustomProviderIfUnchanged(providerId, current, next)).toBe(true);
      const reloaded = (await getCustomProvider(providerId))!;
      const saved = reloaded.runtimes.pi!.models;
      const provider = buildUserProvider(reloaded);
      const chat = provider.models.pi!.filter(model => isAgentSelectableModel(model, { userProvider: true }));
      expect(chat.map(model => model.id).sort()).toEqual([...ids].sort());
      expect(saved.find(model => model.id === ids[1])?.defaultEnabled).toBe(false);
      const imageIds = (provider.imageModels ?? []).map(model => model.id).sort();
      for (const model of saved) {
        const hasImage = imageIds.includes(model.id);
        expect(model.discoveredCost?.input).toBe(price);
        expect(model.discoveredMetadata?.mode).toBe(hasImage ? 'image_generation' : 'chat');
        expect(provider.models.pi!.find(candidate => candidate.id === model.id)?.mode)
          .toBe(hasImage ? 'image_generation' : 'chat');
        expect(model.discoveredMetadata?.modalities?.output).toEqual(hasImage ? ['text', 'image'] : ['text']);
      }
      return { complete: catalog.complete, imageIds };
    };

    const firstImages = [...ids.slice(0, 2)].sort();
    expect(await refresh('initial', 2)).toEqual({ complete: true, imageIds: firstImages });
    expect(await refresh('linked', 2.25)).toEqual({ complete: true, imageIds: firstImages });
    expect(await refresh('conflict', 2.5)).toEqual({ complete: false, imageIds: firstImages });
    expect(await refresh('timeout', 3)).toEqual({ complete: false, imageIds: firstImages });
    expect(await refresh('unfiltered', 3.25)).toEqual({ complete: false, imageIds: firstImages });
    expect(await refresh('error', 3.5)).toEqual({ complete: false, imageIds: firstImages });
    expect(await refresh('partial', 4)).toEqual({ complete: false, imageIds: [...ids.slice(0, 3)].sort() });
    expect(await refresh('empty', 5)).toEqual({ complete: false, imageIds: [] });
    expect(await refresh('initial', 6)).toEqual({ complete: true, imageIds: firstImages });
    expect(await refresh('removed', 7)).toEqual({ complete: true, imageIds: [ids[1]] });
    expect(await refresh('flagged', 8)).toEqual({ complete: false, imageIds: [ids[1], ids[2]].sort() });
    expect(await refresh('error', 9)).toEqual({ complete: false, imageIds: [ids[1], ids[2]].sort() });
    expect(await refresh('removed', 10)).toEqual({ complete: true, imageIds: [ids[1]] });
  });

  it('restores Token Rhythm configuration and explicit model overrides after closing and reopening SQLite', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-tokenrhythm-'));
    const file = join(directory, 'fixture.db');
    try {
      mountDb(file);
      const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'tokenrhythm')!;
      const config: CustomProviderConfig = { id: 'tokenrhythm-fixture', name: 'Fake Key / Simulated Data', runtimes:
        Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, {
          ...runtime, catalogPresetId: preset.id, models: [
            { id: 'account-model', name: 'User name', contextWindow: 8192, maxOutputTokens: 512, defaultEnabled: false },
            { id: 'manual-model', name: 'Manual model' },
          ],
        }])) };
      await createCustomProvider(config);
      clearCurrentDbClient(client!);
      raw!.close(); raw = null; client = null;
      mountDb(file, false);
      const restored = (await getCustomProvider(config.id))!;
      expect(restored).toMatchObject(config);
      const provider = buildUserProvider(restored, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
      for (const agent of provider.agents) {
        expect(provider.models[agent]![0]).toMatchObject({ id: 'account-model', contextWindow: 8192, maxOutput: 512, defaultEnabled: false });
        expect(provider.models[agent]![1].id).toBe('manual-model');
      }
    } finally {
      if (client) clearCurrentDbClient(client);
      raw?.close(); raw = null; client = null;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('persists native account speed discovery without granting another account or engine access', async () => {
    mountDb();
    const native: CustomProviderConfig = { id: 'openai-one', name: 'Account one',
      auth: { method: 'oauth', native: 'codex' }, runtimes: { codex: {
        baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses',
        models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' }],
      } } };
    await createCustomProvider(native);
    await createCustomProvider({ ...native, id: 'openai-two', name: 'Account two' });
    const before = (await getCustomProvider(native.id))!;
    const models = mergeDiscoveredRuntimeModels([], mapCodexAppServerModelsToCatalog([{
      id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol',
      description: '', hidden: false, supportedReasoningEfforts: [],
      defaultReasoningEffort: 'medium', isDefault: true, inputModalities: ['text'],
      additionalSpeedTiers: ['fast', 'ultrafast'], serviceTiers: [],
    }]));
    const next = { ...before, runtimes: { codex: { ...before.runtimes.codex!, models } } };
    expect(validateCustomProviderConfig(next).ok).toBe(true);
    expect(await updateCustomProviderIfUnchanged(native.id, before, next)).toBe(true);
    const restored = (await getCustomProvider(native.id))!;
    expect(restored.runtimes.codex!.models[0].supportsUltrafastMode).toBe(true);
    expect((await updateCustomProvider(native.id, before))!.runtimes.codex!.models[0].supportsUltrafastMode).toBe(true);
    expect(buildUserProvider(restored).models.codex![0].supportsUltrafastMode).toBe(true);
    expect(buildUserProvider((await getCustomProvider('openai-two'))!).models.codex![0].supportsUltrafastMode).toBe(false);
    for (const agent of ['codex', 'claude-code', 'pi'] as const) {
      expect(buildUserProvider({ id: 'api', name: 'API', runtimes: {
        [agent]: { baseUrl: 'https://example.test/v1', models: restored.runtimes.codex!.models },
      } }).models[agent]![0].supportsUltrafastMode).not.toBe(true);
    }
    for (const fields of [{ service_tiers: [{ id: 'priority' }] }, {}]) {
      await updateCustomProviderIfUnchanged(native.id, (await getCustomProvider(native.id))!, restored);
      const current = (await getCustomProvider(native.id))!;
      const refreshed = mergeDiscoveredRuntimeModels(current.runtimes.codex!.models,
        parseModelsListResponse({ models: [{ slug: 'gpt-6.1-sol', ...fields }] })!);
      await updateCustomProviderIfUnchanged(native.id, current,
        { ...current, runtimes: { codex: { ...current.runtimes.codex!, models: refreshed } } });
      expect(buildUserProvider((await getCustomProvider(native.id))!).models.codex![0].supportsUltrafastMode).toBe(false);
    }
    await updateCustomProviderIfUnchanged(native.id, (await getCustomProvider(native.id))!, restored);
    expect(await updateCustomProviderIfUnchanged(native.id, restored,
      clearCodexAccountUltrafast(restored))).toBe(true);
    const replaced = (await getCustomProvider(native.id))!;
    expect(buildUserProvider(replaced).models.codex![0].supportsUltrafastMode).toBe(false);
    expect(replaced.runtimes.codex!.models[0].discoveredMetadata).toEqual(models[0].discoveredMetadata);
    expect(validateCustomProviderConfig({ ...next, runtimes: { codex: {
      ...next.runtimes.codex, models: [{ ...models[0], supportsUltrafastMode: 'true' }],
    } } }).ok).toBe(false);
  });

  it('merges a concurrent revocation before saving native account settings', async () => {
    mountDb();
    const config: CustomProviderConfig = { ...valid,
      auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { ...valid.runtimes.codex!,
        models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', supportsUltrafastMode: true }],
      } },
    };
    await createCustomProvider(config);
    let resume!: () => void;
    let ready!: () => void;
    const paused = new Promise<void>(resolve => { ready = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const update = client!.drizzle.update.bind(client!.drizzle);
    const spy = vi.spyOn(client!.drizzle, 'update').mockImplementationOnce((...args: any[]) => {
      const builder = (update as any)(...args);
      const set = builder.set.bind(builder);
      builder.set = (...values: any[]) => {
        const query = set(...values);
        const run = query.run.bind(query);
        query.run = async () => { ready(); await release; return run(); };
        return query;
      };
      return builder;
    });
    try {
      const saving = updateCustomProvider(config.id, { ...config, name: 'Rename kept' });
      await paused;
      expect(await revokeCodexAccountUltrafast(config.id, () => true)).toBe(true);
      resume();
      const saved = await saving;
      expect(saved?.name).toBe('Rename kept');
      expect(saved?.runtimes.codex!.models[0].supportsUltrafastMode).toBe(false);
      expect(buildUserProvider((await getCustomProvider(config.id))!).models.codex![0].supportsUltrafastMode).toBe(false);
    } finally {
      resume();
      spy.mockRestore();
    }
  });

  it('reports an applied model update and rejects a stale snapshot', async () => {
    const worker = await createDbClient({ useInlineWorker: true });
    try {
      for (const sql of CREATE_SQL.split(';').map((part) => part.trim()).filter(Boolean)) {
        await worker.exec(sql);
      }
      setCurrentDbClient(worker, 'test-user');
      await createCustomProvider(valid);
      const before = (await getCustomProvider(valid.id))!;
      const next = { ...before, runtimes: { codex: { ...before.runtimes.codex!, models: [
        ...before.runtimes.codex!.models, { id: 'new-model', name: 'New model' },
      ] } } };
      const applied = await updateCustomProviderIfUnchanged(valid.id, before, next);
      expect((await getCustomProvider(valid.id))?.runtimes.codex?.models).toHaveLength(2);
      expect(applied).toBe(true);
      expect(await updateCustomProviderIfUnchanged(valid.id, before, before)).toBe(false);
      expect((await getCustomProvider(valid.id))?.runtimes.codex?.models).toHaveLength(2);
    } finally {
      clearCurrentDbClient(worker);
      await worker.dispose();
    }
  });
  it('keeps an explicit decision model type and System One protocol through storage and catalog building', async () => {
    mountDb();
    const config: CustomProviderConfig = {
      id: 'local-system-one', name: 'Local System One', auth: { method: 'apiKey' },
      runtimes: { codex: {
        baseUrl: 'http://127.0.0.1:18743/v1', wireProtocol: 'openai-responses', headers: { Authorization: 'Bearer fixture' },
        models: [{ id: 'system-one-local', name: 'System One', mode: 'evaluation', nativeApi: 'typesafe-system-one' }],
      } },
    };
    try {
      expect(validateCustomProviderConfig(config)).toEqual({ ok: true });
      await createCustomProvider(config);
      const restored = (await getCustomProvider(config.id))!;
      expect(restored.runtimes.codex!.models[0]).toMatchObject({
        id: 'system-one-local', mode: 'evaluation', nativeApi: 'typesafe-system-one',
      });
      const provider = buildUserProvider(restored);
      expect(provider.models.codex![0]).toMatchObject({
        id: 'system-one-local', mode: 'evaluation', nativeApi: 'typesafe-system-one',
      });
      expect(provider.models.codex![0].userModelConfig).toMatchObject({
        mode: 'evaluation', nativeApi: 'typesafe-system-one',
      });
      expect(provider.routing.codex?.upstream).toBe('http://127.0.0.1:18743/v1');
    } finally {
      if (client) clearCurrentDbClient(client);
      raw?.close(); raw = null; client = null;
    }
  });
});

describe('validateCustomProviderConfig (per-runtime)', () => {
  it('accepts only the native Codex route for account credentials', () => {
    const account: CustomProviderConfig = { id: 'openai-work', name: 'Work', auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses', models: [] } } };
    expect(validateCustomProviderConfig(account).ok).toBe(true);
    expect(validateCustomProviderConfig({ ...account, runtimes: { codex: { ...account.runtimes.codex, baseUrl: 'https://other.invalid' } } }).ok).toBe(false);
    expect(validateCustomProviderConfig({ ...account, runtimes: { codex: { ...account.runtimes.codex, headers: { Authorization: 'secret' } } } }).ok).toBe(false);
  });
  it.each(['codex', 'claude-code', 'pi'] as const)(
    'round-trips opaque preset references for %s',
    async (agent) => {
      mountDb();
      for (const catalogPresetId of ['My_Preset', 'vendor/preset:v2', '预设', 'x'.repeat(300)]) {
        const config: CustomProviderConfig = {
          id: 'preset-reference',
          name: 'Reference',
          runtimes: {
            [agent]: {
              baseUrl: 'https://example.test/v1',
              catalogPresetId,
              wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-chat',
              models: [{ id: 'model', name: 'Model' }],
            },
          },
        };
        expect(validateCustomProviderConfig(config).ok).toBe(true);
        await createCustomProvider(config);
        expect((await getCustomProvider(config.id))?.runtimes[agent]?.catalogPresetId).toBe(
          catalogPresetId,
        );
        expect((await listCustomProviders())[0]?.runtimes[agent]?.catalogPresetId).toBe(
          catalogPresetId,
        );
        await deleteCustomProvider(config.id);
      }
      for (const catalogPresetId of ['', 42, null]) {
        expect(
          validateCustomProviderConfig({
            ...valid,
            runtimes: {
              [agent]: {
                baseUrl: 'https://example.test/v1',
                wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-chat',
                catalogPresetId,
                models: [],
              },
            },
          }).ok,
        ).toBe(false);
      }
    },
  );
  it.each(['user@', ':secret@', 'user:secret@', 'us%65r:s%65cret@'])(
    'rejects credentials in modelsUrl without exposing them: %s',
    (userinfo) => {
      expect(
        validateCustomProviderConfig({
          ...valid,
          runtimes: {
            codex: {
              ...valid.runtimes.codex!,
              modelsUrl: `https://${userinfo}openrouter.ai/api/v1/models`,
            },
          },
        }),
      ).toEqual({
        ok: false,
        code: 'INVALID_PARAMS',
        message: "runtime 'codex' modelsUrl must not contain embedded credentials",
      });
    },
  );

  it('accepts a valid single-runtime config', () => {
    expect(validateCustomProviderConfig(valid)).toEqual({ ok: true });
  });

  it('accepts two runtimes with independent baseUrl/models', () => {
    expect(
      validateCustomProviderConfig({
        id: 'vendor',
        name: 'Vendor',
        runtimes: {
          'claude-code': { baseUrl: 'https://v.ai/anthropic', models: [{ id: 'c', name: 'C' }] },
          codex: { baseUrl: 'https://v.ai/openai/v1', models: [{ id: 'g', name: 'G' }] },
        },
      }),
    ).toEqual({ ok: true });
  });

  it('rejects bad / reserved ids', () => {
    expect(validateCustomProviderConfig({ ...valid, id: 'Bad Id' }).ok).toBe(false);
    expect(validateCustomProviderConfig({ ...valid, id: 'xd' }).ok).toBe(false);
    expect(validateCustomProviderConfig({ ...valid, id: 'xai' }).ok).toBe(false);
    expect(validateCustomProviderConfig({ ...valid, id: 'xai' }, { allowLegacyXai: true }).ok).toBe(
      true,
    );
    expect(validateCustomProviderConfig({ ...valid, id: 'cindy' }).ok).toBe(false);
  });

  it('rejects empty runtimes / invalid runtime key', () => {
    expect(validateCustomProviderConfig({ ...valid, runtimes: {} }).ok).toBe(false);
    expect(
      validateCustomProviderConfig({ ...valid, runtimes: { bogus: valid.runtimes.codex } }).ok,
    ).toBe(false);
  });

  it('rejects runtime with bad baseUrl / missing model fields', () => {
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: { codex: { baseUrl: 'ftp://x', models: [] } },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: {
          codex: {
            baseUrl: 'https://user:secret@x/v1',
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }),
    ).toEqual({
      ok: false,
      code: 'INVALID_PARAMS',
      message: "runtime 'codex' baseUrl must not contain embedded credentials",
    });
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: { codex: { baseUrl: 'https://x/v1', models: [{ id: '', name: 'y' }] } },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: {
          pi: {
            baseUrl: 'https://x/v1',
            models: [{ id: 'm', name: 'M', supportsImageInput: 'yes' }],
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: {
          codex: {
            baseUrl: 'https://x/v1',
            models: [{ id: 'm', name: 'M', defaultEnabled: 'false' }],
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: {
          codex: {
            baseUrl: 'https://x/v1',
            models: [{ id: 'm', name: 'M', contextWindow: 0 }],
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('accepts a pi runtime (BYOM) with any of pi wire protocols', () => {
    for (const wp of ['anthropic-messages', 'openai-responses', 'openai-chat']) {
      expect(
        validateCustomProviderConfig({
          id: 'localpi',
          name: 'Local pi',
          auth: { method: 'none' },
          runtimes: {
            pi: {
              baseUrl: 'http://127.0.0.1:11434/v1',
              wireProtocol: wp,
              models: [{ id: 'm', name: 'M' }],
            },
          },
        }).ok,
      ).toBe(true);
    }
  });

  it('requires a default protocol on newly saved Pi runtimes', () => {
    expect(
      validateCustomProviderConfig({
        id: 'localpi',
        name: 'Local pi',
        auth: { method: 'none' },
        runtimes: {
          pi: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            models: [{ id: 'm', name: 'M', piApi: 'openai-responses' }],
          },
        },
      }),
    ).toEqual({
      ok: false,
      code: 'INVALID_PARAMS',
      message: "runtime 'pi' wireProtocol required",
    });
  });

  it('accepts a same-origin model route and rejects unsafe route variants', () => {
    const config = (route: unknown) => ({
      ...valid,
      runtimes: {
        codex: {
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          wireProtocol: 'openai-chat',
          models: [{ id: 'glm-5.3', name: 'GLM-5.3', route }],
        },
      },
    });
    expect(
      validateCustomProviderConfig(
        config({
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          wireProtocol: 'openai-responses',
        }),
      ),
    ).toEqual({ ok: true });
    expect(
      validateCustomProviderConfig(
        config({
          baseUrl: 'https://evil.example/api/v1',
          wireProtocol: 'openai-responses',
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig(
        config({
          baseUrl: 'https://user:secret@open.bigmodel.cn/api/v1',
          wireProtocol: 'openai-responses',
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig(
        config({ baseUrl: 'https://open.bigmodel.cn/api/v1', wireProtocol: 'bogus' }),
      ).ok,
    ).toBe(false);
  });

  it('accepts supported per-model piApi values only on a Pi runtime', () => {
    for (const piApi of [
      'anthropic-messages',
      'openai-responses',
      'openai-completions',
      'google-generative-ai',
    ]) {
      expect(
        validateCustomProviderConfig({
          id: 'pi-api',
          name: 'Pi API',
          runtimes: {
            pi: {
              baseUrl: 'https://example.com/v1',
              wireProtocol: 'openai-chat',
              models: [{ id: 'm', name: 'M', piApi }],
            },
          },
        }).ok,
      ).toBe(true);
    }
    expect(
      validateCustomProviderConfig({
        id: 'bad-pi-api',
        name: 'Bad Pi API',
        runtimes: {
          pi: {
            baseUrl: 'https://example.com/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'm', name: 'M', piApi: 'claude-v1' }],
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        id: 'wrong-runtime-pi-api',
        name: 'Wrong runtime Pi API',
        runtimes: {
          codex: {
            baseUrl: 'https://example.com/v1',
            models: [{ id: 'm', name: 'M', piApi: 'openai-responses' }],
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('restores explicit Codex efforts and defaults after reopening SQLite without upgrading other models', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-codex-efforts-'));
    const file = join(directory, 'fixture.db');
    try {
      mountDb(file);
      const config: CustomProviderConfig = {
        id: 'codex-efforts',
        name: 'Codex efforts',
        runtimes: {
          codex: {
            baseUrl: 'http://127.0.0.1:8080/v1',
            models: [
              {
                id: 'gpt-6.3-astra', name: 'Explicit', reasoning: true,
                reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
                reasoningDefaultEffort: 'persistent',
              },
              { id: 'legacy', name: 'Legacy' },
            ],
          },
        },
      };
      expect(validateCustomProviderConfig(config)).toEqual({ ok: true });
      await createCustomProvider(config);
      clearCurrentDbClient(client!);
      raw!.close();
      raw = null;
      client = null;
      mountDb(file, false);
      const restored = (await getCustomProvider(config.id))!;
      expect(restored.runtimes.codex?.models).toEqual(config.runtimes.codex?.models);
      const [explicit, legacy] = buildUserProvider(restored, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.codex!;
      expect(explicit.efforts).toEqual(config.runtimes.codex!.models[0].reasoningEfforts);
      expect(explicit.defaultEffort).toBe('persistent');
      expect(legacy.efforts).not.toContain('ultra');
      expect(legacy.efforts).not.toContain('persistent');
      restored.runtimes.codex!.models[0].reasoningDefaultEffort = 'ultra';
      expect(validateCustomProviderConfig(restored)).toEqual({ ok: true });
      await updateCustomProvider(config.id, restored);
      expect(buildUserProvider((await getCustomProvider(config.id))!).models.codex![0].defaultEffort).toBe('ultra');
    } finally {
      if (client) clearCurrentDbClient(client);
      raw?.close();
      raw = null;
      client = null;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('accepts inherited reasoning capabilities while validating explicit effort lists', () => {
    const config = (model: Record<string, unknown>, agent: 'pi' | 'codex' | 'claude-code' = 'pi') => ({
      id: 'reasoning-provider',
      name: 'Reasoning provider',
      runtimes: {
        [agent]: {
          baseUrl: 'https://example.com/v1',
          ...(agent === 'pi' ? { wireProtocol: 'openai-chat' } : {}),
          models: [{ id: 'reasoner', name: 'Reasoner', ...model }],
        },
      },
    });

    expect(
      validateCustomProviderConfig(
        config({
          reasoning: true,
          reasoningEfforts: ['low', 'high', 'xhigh'],
          reasoningDefaultEffort: 'high',
        }),
      ),
    ).toEqual({ ok: true });
    expect(validateCustomProviderConfig(config({ reasoning: true })).ok).toBe(true);
    expect(validateCustomProviderConfig(config({ reasoning: true, reasoningEfforts: [] })).ok).toBe(true);
    expect(
      validateCustomProviderConfig(
        config({
          reasoning: true,
          reasoningEfforts: ['high', 'high'],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig(
        config({
          reasoning: true,
          reasoningEfforts: ['ultra'],
        }),
      ).ok,
    ).toBe(false);
    for (const effort of ['ultra', 'persistent']) {
      const model = { reasoning: true, reasoningEfforts: [effort], reasoningDefaultEffort: effort };
      expect(validateCustomProviderConfig(config(model, 'codex')).ok).toBe(true);
      expect(validateCustomProviderConfig(config(model, 'pi')).ok).toBe(false);
      expect(validateCustomProviderConfig(config(model, 'claude-code')).ok).toBe(false);
      expect(validateCustomProviderConfig(config({ ...model, reasoningEfforts: ['high'] }, 'codex')).ok).toBe(false);
      expect(validateCustomProviderConfig(config({ ...model, reasoningEfforts: [effort, effort] }, 'codex')).ok).toBe(false);
    }
    expect(validateCustomProviderConfig(config({ reasoningEfforts: ['high'] })).ok).toBe(false);
    expect(
      validateCustomProviderConfig(
        config({
          reasoning: true,
          reasoningEfforts: ['low', 'high'],
          reasoningDefaultEffort: 'max',
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig(
        config(
          {
            reasoning: true,
            reasoningEfforts: ['high'],
          },
          'codex',
        ),
      ).ok,
    ).toBe(true);
    expect(
      validateCustomProviderConfig(
        config(
          {
            reasoning: true,
            reasoningEfforts: ['minimal'],
          },
          'codex',
        ),
      ).ok,
    ).toBe(false);
  });

  it('rejects an invalid wireProtocol on a pi runtime', () => {
    expect(
      validateCustomProviderConfig({
        id: 'localpi',
        name: 'Local pi',
        auth: { method: 'none' },
        runtimes: {
          pi: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            wireProtocol: 'bogus-proto',
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }).ok,
    ).toBe(false);
  });
});

describe('custom-provider-store CRUD (per-runtime)', () => {
  it('round-trips explicit deferred tools on Claude Messages only', async () => {
    mountDb();
    const runtime = { baseUrl: 'http://127.0.0.1:8080/v1', models: [{ id: 'local', name: 'Local' }], supportsDeferredTools: true };
    const config = { id: 'custom-messages', name: 'Messages', runtimes: { 'claude-code': runtime } };
    for (const runtimes of [
      { 'claude-code': { ...runtime, supportsDeferredTools: 'true' } },
      { 'claude-code': { ...runtime, wireProtocol: 'openai-chat' } },
      { pi: { ...runtime, wireProtocol: 'anthropic-messages' } },
    ]) expect(validateCustomProviderConfig({ ...config, runtimes }).ok).toBe(false);
    await createCustomProvider(config);
    expect((await getCustomProvider(config.id))?.runtimes['claude-code']?.supportsDeferredTools).toBe(true);
    await updateCustomProvider(config.id, { ...config, runtimes: { 'claude-code': { ...runtime, supportsDeferredTools: false } } });
    expect((await getCustomProvider(config.id))?.runtimes['claude-code']?.supportsDeferredTools).toBeUndefined();
  });
  it('round-trips an explicit standalone Images API independently of chat wire and hosted tools', async () => {
    mountDb();
    const config = {
      id: 'standalone-images', name: 'Standalone images',
      runtimes: { pi: {
        baseUrl: 'http://127.0.0.1:8080/v1', wireProtocol: 'openai-chat' as const,
        imageApi: 'openai-images' as const,
        models: [{ id: 'gpt-image-2', name: 'Image', mode: 'image_generation' }],
      } },
    };
    expect(validateCustomProviderConfig(config)).toEqual({ ok: true });
    expect(validateCustomProviderConfig({
      ...config, runtimes: { pi: { ...config.runtimes.pi, imageApi: 'private-cli' } },
    }).ok).toBe(false);
    await createCustomProvider(config);
    const stored = await getCustomProvider(config.id);
    expect(stored?.runtimes.pi?.imageApi).toBe('openai-images');
    expect(stored?.runtimes.pi?.supportsImageGeneration).toBeUndefined();
    const { imageApi: _removed, ...runtime } = config.runtimes.pi;
    await updateCustomProvider(config.id, { ...config, runtimes: { pi: runtime } });
    expect((await getCustomProvider(config.id))?.runtimes.pi?.imageApi).toBeUndefined();
  });
  it.each(['xai-videos', 'minimax-videos', 'openai-videos'] as const)('round-trips %s independently of chat wire and hosted tools', async videoApi => {
    mountDb();
    const config = {
      id: 'standalone-videos', name: 'Standalone videos',
      runtimes: { pi: {
        baseUrl: 'http://127.0.0.1:8080/v1', wireProtocol: 'openai-chat' as const,
        videoApi,
        models: [{ id: 'private-video', name: 'Video', mode: 'video_generation' }],
      } },
    };
    expect(validateCustomProviderConfig(config)).toEqual({ ok: true });
    expect(validateCustomProviderConfig({
      ...config, runtimes: { pi: { ...config.runtimes.pi, videoApi: 'private-cli' } },
    }).ok).toBe(false);
    await createCustomProvider(config);
    const stored = await getCustomProvider(config.id);
    expect(stored?.runtimes.pi?.videoApi).toBe(videoApi);
    expect(stored?.runtimes.pi?.supportsImageGeneration).toBeUndefined();
    const { videoApi: _removed, ...runtime } = config.runtimes.pi;
    await updateCustomProvider(config.id, { ...config, runtimes: { pi: runtime } });
    expect((await getCustomProvider(config.id))?.runtimes.pi?.videoApi).toBeUndefined();
  });

  it('accepts image generation only for a Codex runtime with an OpenAI Responses route', () => {
    const model = { id: 'image-chat', name: 'Image Chat' };
    expect(
      validateCustomProviderConfig({
        id: 'image-provider',
        name: 'Image Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://example.com/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [model],
          },
        },
      }),
    ).toEqual({ ok: true });
    expect(
      validateCustomProviderConfig({
        id: 'chat-provider',
        name: 'Chat Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://example.com/v1',
            wireProtocol: 'openai-chat',
            supportsImageGeneration: true,
            models: [model],
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        id: 'pi-provider',
        name: 'Pi Provider',
        runtimes: {
          pi: {
            baseUrl: 'https://example.com/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [model],
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      validateCustomProviderConfig({
        id: 'mixed-provider',
        name: 'Mixed Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://example.com/v1',
            wireProtocol: 'openai-chat',
            supportsImageGeneration: true,
            models: [
              {
                ...model,
                route: {
                  baseUrl: 'https://example.com/responses',
                  wireProtocol: 'openai-responses',
                },
              },
            ],
          },
        },
      }),
    ).toEqual({ ok: true });
  });

  it('creates, lists, gets, updates, deletes', async () => {
    mountDb();
    expect(await listCustomProviders()).toEqual([]);

    await createCustomProvider(valid);
    const list = await listCustomProviders();
    expect(list).toHaveLength(1);
    expect(list[0].runtimes.codex?.baseUrl).toBe('https://openrouter.ai/api/v1');

    const got = await getCustomProvider('openrouter');
    expect(got?.name).toBe('OpenRouter');

    const updated = await updateCustomProvider('openrouter', {
      ...valid,
      name: 'OR v2',
      runtimes: {
        ...valid.runtimes,
        'claude-code': {
          baseUrl: 'https://openrouter.ai/anthropic',
          models: [{ id: 'x/y', name: 'XY' }],
        },
      },
    });
    expect(updated?.name).toBe('OR v2');
    const after = await getCustomProvider('openrouter');
    expect(Object.keys(after?.runtimes ?? {}).sort()).toEqual(['claude-code', 'codex']);
    expect(after?.runtimes['claude-code']?.baseUrl).toBe('https://openrouter.ai/anthropic');

    await deleteCustomProvider('openrouter');
    expect(await listCustomProviders()).toEqual([]);
    expect(await getCustomProvider('openrouter')).toBeNull();
  });

  it('applies discovered models only while the saved provider still matches its snapshot', async () => {
    mountDb();
    await createCustomProvider(valid, 1_000);
    const snapshot = await getCustomProvider('openrouter');
    expect(snapshot).not.toBeNull();
    const discovered = {
      ...snapshot!,
      runtimes: {
        ...snapshot!.runtimes,
        codex: {
          ...snapshot!.runtimes.codex!,
          models: [...snapshot!.runtimes.codex!.models, { id: 'new-model', name: 'New model' }],
        },
      },
    };

    expect(await updateCustomProviderIfUnchanged('openrouter', snapshot!, discovered, 1_000)).toBe(
      true,
    );
    expect((await getCustomProvider('openrouter'))?.runtimes.codex?.models).toHaveLength(2);

    await updateCustomProvider(
      'openrouter',
      {
        ...valid,
        name: 'Edited in another window',
      },
      1_000,
    );
    expect(
      await updateCustomProviderIfUnchanged(
        'openrouter',
        discovered,
        {
          ...discovered,
          name: 'Stale discovery write',
        },
        1_000,
      ),
    ).toBe(false);
    expect((await getCustomProvider('openrouter'))?.name).toBe('Edited in another window');
  });

  it('recovers malformed stored updated_at values in both update paths', async () => {
    mountDb();
    const rows = [
      ['iso-update', '2026-08-19T01:45:07Z'],
      ['invalid-update', 'not-a-timestamp'],
      ['numeric-discovery', '1234'],
      ['iso-discovery', '2026-08-19T01:45:07Z'],
    ] as const;
    const insert = raw!.prepare(
      `INSERT INTO custom_providers
        (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [id, updatedAt] of rows) {
      insert.run(id, id, JSON.stringify(valid.runtimes), null, 0, 1, updatedAt);
    }

    await updateCustomProvider('iso-update', { ...valid, id: 'iso-update' }, 2_000);
    await updateCustomProvider('invalid-update', { ...valid, id: 'invalid-update' }, 3_000);
    const numericSnapshot = await getCustomProvider('numeric-discovery');
    expect(numericSnapshot).not.toBeNull();
    expect(
      await updateCustomProviderIfUnchanged(
        'numeric-discovery',
        numericSnapshot!,
        { ...numericSnapshot!, name: 'numeric-discovery-updated' },
        1_000,
      ),
    ).toBe(true);
    const isoSnapshot = await getCustomProvider('iso-discovery');
    expect(isoSnapshot).not.toBeNull();
    expect(
      await updateCustomProviderIfUnchanged(
        'iso-discovery',
        isoSnapshot!,
        { ...isoSnapshot!, name: 'iso-discovery-updated' },
        4_000,
      ),
    ).toBe(true);

    const updated = raw!
      .prepare('SELECT id, updated_at FROM custom_providers ORDER BY id')
      .all() as Array<{
      id: string;
      updated_at: unknown;
    }>;
    expect(updated).toEqual([
      { id: 'invalid-update', updated_at: 3_000 },
      { id: 'iso-discovery', updated_at: 4_000 },
      { id: 'iso-update', updated_at: 2_000 },
      { id: 'numeric-discovery', updated_at: 1_235 },
    ]);
  });

  it('never persists headers and still dedupes models on normalize', async () => {
    mountDb();
    await createCustomProvider({
      ...valid,
      runtimes: {
        codex: {
          baseUrl: 'https://openrouter.ai/api/v1',
          models: [
            { id: 'a', name: 'A', contextWindow: 1_000_000 },
            { id: 'a', name: 'A dup' },
            { id: 'hidden', name: 'Hidden', defaultEnabled: false },
            { id: 'checked', name: 'Checked', defaultEnabled: true },
          ],
          headers: { 'X-Org': 'acme' },
        },
      },
    });
    const got = await getCustomProvider('openrouter');
    expect(got?.runtimes.codex?.models).toEqual([
      { id: 'a', name: 'A', contextWindow: 1_000_000 },
      { id: 'hidden', name: 'Hidden', defaultEnabled: false },
      { id: 'checked', name: 'Checked', defaultEnabled: true },
    ]);
    expect(got?.runtimes.codex?.headers).toBeUndefined();
  });

  it('persists automatic and explicit interface choices without derived API snapshots', async () => {
    mountDb();
    await createCustomProvider({ ...valid, runtimes: { codex: { ...valid.runtimes.codex!, models: [
      { id: 'automatic', name: 'Automatic', interfaceId: 'auto' },
      { id: 'explicit', name: 'Explicit', interfaceId: 'vendor-responses' },
    ] } } });
    const stored = await getCustomProvider(valid.id);
    expect(stored?.runtimes.codex?.models).toEqual([
      { id: 'automatic', name: 'Automatic', interfaceId: 'auto' },
      { id: 'explicit', name: 'Explicit', interfaceId: 'vendor-responses' },
    ]);
    await updateCustomProvider(valid.id, { ...stored!, name: 'Renamed' });
    expect((await getCustomProvider(valid.id))?.runtimes).toEqual(stored?.runtimes);
  });

  it('round-trips explicit true and false Pi image-input capabilities', async () => {
    mountDb();
    await createCustomProvider({
      id: 'visual-pi',
      name: 'Visual Pi',
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [
            { id: 'vision', name: 'Vision', supportsImageInput: true },
            { id: 'legacy', name: 'Legacy' },
            { id: 'explicit-text', name: 'Explicit text', supportsImageInput: false },
          ],
        },
      },
    });
    expect((await getCustomProvider('visual-pi'))?.runtimes.pi?.models).toEqual([
      { id: 'vision', name: 'Vision', supportsImageInput: true },
      { id: 'legacy', name: 'Legacy' },
      { id: 'explicit-text', name: 'Explicit text', supportsImageInput: false },
    ]);
  });

  it('round-trips the upstream listing marker and rejects non-true values', async () => {
    mountDb();
    const runtime = (listedUpstream?: unknown) => ({ codex: { baseUrl: 'https://gw.example/v1', models: [
      { id: 'listed', name: 'Listed', discoveredMetadata: {}, listedUpstream },
      { id: 'manual', name: 'Manual' },
    ] } });
    expect(validateCustomProviderConfig({ id: 'gw', name: 'Gateway', runtimes: runtime(false) } as never).ok).toBe(false);
    await createCustomProvider({ id: 'gw', name: 'Gateway', runtimes: runtime(true) as never });
    expect((await getCustomProvider('gw'))?.runtimes.codex?.models).toEqual([
      { id: 'listed', name: 'Listed', discoveredMetadata: {}, listedUpstream: true },
      { id: 'manual', name: 'Manual' },
    ]);
  });

  it('round-trips only an explicitly enabled Codex image-generation capability', async () => {
    mountDb();
    await createCustomProvider({
      id: 'imagegen-provider',
      name: 'Imagegen Provider',
      runtimes: {
        codex: {
          baseUrl: 'https://example.com/v1',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [
            { id: 'enabled', name: 'Enabled' },
            { id: 'legacy', name: 'Legacy' },
          ],
        },
      },
    });
    expect((await getCustomProvider('imagegen-provider'))?.runtimes.codex).toMatchObject({
      supportsImageGeneration: true,
      models: [
        { id: 'enabled', name: 'Enabled' },
        { id: 'legacy', name: 'Legacy' },
      ],
    });
  });

  it('round-trips the Pi official catalog provider id without adding it to other runtimes', async () => {
    mountDb();
    await createCustomProvider({
      id: 'official-pi',
      name: 'Official Pi',
      runtimes: {
        pi: {
          baseUrl: 'https://api.deepseek.com',
          piCatalogProviderId: 'deepseek',
          models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
        },
      },
    });
    expect((await getCustomProvider('official-pi'))?.runtimes.pi?.piCatalogProviderId).toBe(
      'deepseek',
    );
    expect(
      validateCustomProviderConfig({
        id: 'bad-catalog-runtime',
        name: 'Bad',
        runtimes: {
          codex: {
            baseUrl: 'https://api.example/v1',
            piCatalogProviderId: 'deepseek',
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('keeps the Pi catalog marker when models are only removed', async () => {
    mountDb();
    const model = (id: string) => ({ id, name: id, contextWindow: 1_000_000 });
    const original = await createCustomProvider({
      id: 'official-pi-removed', name: 'Official Pi', runtimes: { pi: {
        baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat', piCatalogProviderId: 'deepseek',
        models: [model('deepseek-v4-pro'), model('deepseek-v4-flash')],
      } },
    });
    const removed = await updateCustomProvider('official-pi-removed', { ...original, runtimes: { pi: {
      ...original.runtimes.pi!, models: [original.runtimes.pi!.models[0]!],
    } } });
    expect(removed?.runtimes.pi?.piCatalogProviderId).toBe('deepseek');
    const edited = await updateCustomProvider('official-pi-removed', { ...original, runtimes: { pi: {
      ...original.runtimes.pi!, models: [{ ...original.runtimes.pi!.models[0]!, contextWindow: 64_000 }],
    } } });
    expect(edited?.runtimes.pi).not.toHaveProperty('piCatalogProviderId');
  });

  it('clears the Pi catalog marker when any write path changes saved model metadata', async () => {
    mountDb();
    const original = await createCustomProvider({
      id: 'official-pi-edited',
      name: 'Official Pi',
      runtimes: {
        pi: {
          baseUrl: 'https://api.deepseek.com',
          wireProtocol: 'openai-chat',
          piCatalogProviderId: 'deepseek',
          models: [
            {
              id: 'deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              contextWindow: 1_000_000,
              reasoning: true,
              reasoningEfforts: ['high', 'max'],
              reasoningDefaultEffort: 'high',
            },
          ],
        },
      },
    });
    const edited: CustomProviderConfig = {
      ...original,
      runtimes: {
        ...original.runtimes,
        pi: {
          ...original.runtimes.pi!,
          models: [
            {
              ...original.runtimes.pi!.models[0]!,
              name: 'My DeepSeek',
              contextWindow: 64_000,
              supportsImageInput: true,
              reasoningEfforts: ['low'],
              reasoningDefaultEffort: 'low',
            },
          ],
        },
      },
    };
    expect(
      (
        await updateCustomProvider('official-pi-edited', {
          ...original,
          name: 'Renamed provider only',
        })
      )?.runtimes.pi?.piCatalogProviderId,
    ).toBe('deepseek');
    const defaultProtocolRoundTrip: CustomProviderConfig = {
      ...original,
      runtimes: {
        ...original.runtimes,
        pi: { ...original.runtimes.pi!, wireProtocol: undefined },
      },
    };
    expect(
      (await updateCustomProvider('official-pi-edited', defaultProtocolRoundTrip))?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');
    await updateCustomProvider('official-pi-edited', original);
    expect(
      (
        await updateCustomProvider('official-pi-edited', {
          ...original,
          runtimes: {
            ...original.runtimes,
            pi: {
              ...original.runtimes.pi!,
              wireProtocol: 'anthropic-messages',
            },
          },
        })
      )?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');

    await updateCustomProvider('official-pi-edited', original);
    expect(
      (await updateCustomProvider('official-pi-edited', edited))?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');

    const second = await createCustomProvider({
      ...original,
      id: 'official-pi-discovered',
    });
    expect(
      await updateCustomProviderIfUnchanged(second.id, second, {
        ...second,
        runtimes: {
          ...second.runtimes,
          pi: {
            ...second.runtimes.pi!,
            models: [
              ...second.runtimes.pi!.models,
              { id: 'new-from-models-url', name: 'New model' },
            ],
          },
        },
      }),
    ).toBe(true);
    expect((await getCustomProvider(second.id))?.runtimes.pi?.piCatalogProviderId).toBe('deepseek');

    const replaced = await createCustomProvider({
      ...original,
      id: 'official-pi-replaced',
    });
    expect(
      (
        await updateCustomProvider(replaced.id, {
          ...replaced,
          runtimes: {
            ...replaced.runtimes,
            pi: {
              ...replaced.runtimes.pi!,
              models: [
                {
                  id: 'deepseek-v4-flash',
                  name: 'My Flash Model',
                  contextWindow: 64_000,
                  supportsImageInput: true,
                  reasoning: true,
                  reasoningEfforts: ['low'],
                  reasoningDefaultEffort: 'low',
                },
              ],
            },
          },
        })
      )?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');
    expect((await getCustomProvider(replaced.id))?.runtimes.pi).toMatchObject({
      models: [
        {
          id: 'deepseek-v4-flash',
          name: 'My Flash Model',
          contextWindow: 64_000,
          supportsImageInput: true,
          reasoning: true,
          reasoningEfforts: ['low'],
          reasoningDefaultEffort: 'low',
        },
      ],
    });

    const deleted = await createCustomProvider({
      ...original,
      id: 'official-pi-deleted',
    });
    expect(
      (
        await updateCustomProvider(deleted.id, {
          ...deleted,
          runtimes: {
            ...deleted.runtimes,
            pi: { ...deleted.runtimes.pi!, models: [] },
          },
        })
      )?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');
    const deletedSnapshot = await getCustomProvider(deleted.id);
    expect(
      (
        await updateCustomProvider(deleted.id, {
          ...deletedSnapshot!,
          runtimes: {
            ...deletedSnapshot!.runtimes,
            pi: {
              ...deletedSnapshot!.runtimes.pi!,
              models: deleted.runtimes.pi!.models,
            },
          },
        })
      )?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');

    const duplicate = await createCustomProvider({
      ...original,
      id: 'official-pi-duplicate',
    });
    expect(
      (
        await updateCustomProvider(duplicate.id, {
          ...duplicate,
          runtimes: {
            ...duplicate.runtimes,
            pi: {
              ...duplicate.runtimes.pi!,
              models: [
                { ...duplicate.runtimes.pi!.models[0]!, name: 'Edited first duplicate' },
                duplicate.runtimes.pi!.models[0]!,
              ],
            },
          },
        })
      )?.runtimes.pi,
    ).not.toHaveProperty('piCatalogProviderId');
  });

  it('round-trips explicit Pi reasoning choices separately from inheritance', async () => {
    mountDb();
    await createCustomProvider({
      id: 'reasoning-pi',
      name: 'Reasoning Pi',
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [
            {
              id: 'reasoner',
              name: 'Reasoner',
              reasoning: true,
              reasoningEfforts: ['low', 'high', 'xhigh'],
              reasoningDefaultEffort: 'xhigh',
            },
            { id: 'legacy', name: 'Legacy' },
            { id: 'explicit-off', name: 'Explicit off', reasoning: false },
          ],
        },
      },
    });
    expect((await getCustomProvider('reasoning-pi'))?.runtimes.pi?.models).toEqual([
      {
        id: 'reasoner',
        name: 'Reasoner',
        reasoning: true,
        reasoningEfforts: ['low', 'high', 'xhigh'],
        reasoningDefaultEffort: 'xhigh',
      },
      { id: 'legacy', name: 'Legacy' },
      { id: 'explicit-off', name: 'Explicit off', reasoning: false },
    ]);
  });

  it.each(['codex', 'claude-code', 'pi'] as const)(
    'preserves reasoning off across %s updates and restores inheritance on deletion',
    async (agent) => {
      mountDb();
      const provider = await createCustomProvider({
        id: 'reasoning-choice',
        name: 'Choice',
        auth: { method: 'none' },
        runtimes: {
          [agent]: {
            baseUrl: 'https://example.test/v1',
            models: [
              {
                id: 'model',
                name: 'Model',
                reasoning: true,
                reasoningEfforts: ['low', 'high'],
                reasoningDefaultEffort: 'high',
              },
            ],
          },
        },
      });
      provider.runtimes[agent]!.models = [{ id: 'model', name: 'Model', reasoning: false }];
      await updateCustomProvider(provider.id, provider);
      expect((await getCustomProvider(provider.id))?.runtimes[agent]?.models[0]).toEqual({
        id: 'model',
        name: 'Model',
        reasoning: false,
      });
      expect((await listCustomProviders())[0]?.runtimes[agent]?.models[0]?.reasoning).toBe(false);
      provider.runtimes[agent]!.models = [{ id: 'model', name: 'Model' }];
      await updateCustomProvider(provider.id, provider);
      expect((await getCustomProvider(provider.id))?.runtimes[agent]?.models[0]).not.toHaveProperty(
        'reasoning',
      );
    },
  );

  it('round-trips Claude Code thinking toggle and reasoning efforts', async () => {
    mountDb();
    await createCustomProvider({
      id: 'thinking-cc',
      name: 'Thinking CC',
      auth: { method: 'none' },
      runtimes: {
        'claude-code': {
          baseUrl: 'http://127.0.0.1:11434',
          wireProtocol: 'anthropic-messages',
          models: [
            {
              id: 'qwen3.8:27b-mxfp8',
              name: 'Qwen 3.8',
              reasoning: true,
              reasoningEfforts: ['high', 'max'],
              reasoningDefaultEffort: 'high',
              thinkingToggle: true,
            },
          ],
        },
      },
    });
    expect((await getCustomProvider('thinking-cc'))?.runtimes['claude-code']?.models).toEqual([
      {
        id: 'qwen3.8:27b-mxfp8',
        name: 'Qwen 3.8',
        reasoning: true,
        reasoningEfforts: ['high', 'max'],
        reasoningDefaultEffort: 'high',
        thinkingToggle: true,
      },
    ]);
  });

  it('round-trips a per-model Pi protocol correction', async () => {
    mountDb();
    await createCustomProvider({
      id: 'deepseek-pi',
      name: 'DeepSeek Pi',
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'https://api.deepseek.com',
          wireProtocol: 'openai-responses',
          models: [
            {
              id: 'deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              piApi: 'openai-responses',
            },
          ],
        },
      },
    });

    expect((await getCustomProvider('deepseek-pi'))?.runtimes.pi?.models).toEqual([
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        piApi: 'openai-responses',
      },
    ]);
  });

  it('round-trips an explicit Chat Completions protocol', async () => {
    mountDb();
    await createCustomProvider({
      ...valid,
      runtimes: {
        codex: {
          ...valid.runtimes.codex!,
          wireProtocol: 'openai-chat',
        },
      },
    });
    expect((await getCustomProvider('openrouter'))?.runtimes.codex?.wireProtocol).toBe(
      'openai-chat',
    );
  });

  it('round-trips an explicit Anthropic Messages protocol for Codex', async () => {
    mountDb();
    await createCustomProvider({
      ...valid,
      runtimes: {
        codex: {
          ...valid.runtimes.codex!,
          baseUrl: 'https://api.anthropic.com',
          wireProtocol: 'anthropic-messages',
        },
      },
    });
    expect((await getCustomProvider('openrouter'))?.runtimes.codex?.wireProtocol).toBe(
      'anthropic-messages',
    );
  });

  it('preserves legacy remote auth:none records for repair without deleting them', async () => {
    mountDb();
    raw!
      .prepare(
        `INSERT INTO custom_providers
        (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, 1)`,
      )
      .run(
        'legacy-no-auth',
        'Legacy no auth',
        JSON.stringify({
          codex: {
            baseUrl: 'https://remote.example/v1',
            models: [{ id: 'm', name: 'M' }],
          },
        }),
        JSON.stringify({ method: 'none' }),
      );

    const [loaded] = await listCustomProviders();
    expect(loaded.id).toBe('legacy-no-auth');
    expect(loaded.auth).toEqual({ method: 'none' });
    expect(loaded.runtimes.codex?.baseUrl).toBe('https://remote.example/v1');
    expect(
      raw!.prepare('SELECT auth FROM custom_providers WHERE id = ?').get('legacy-no-auth'),
    ).toEqual({ auth: JSON.stringify({ method: 'none' }) });
  });

  it('keeps legacy loopback auth:none records enabled when loading', async () => {
    mountDb();
    raw!
      .prepare(
        `INSERT INTO custom_providers
        (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, 1)`,
      )
      .run(
        'legacy-loopback',
        'Legacy loopback',
        JSON.stringify({
          codex: {
            baseUrl: 'http://127.0.0.1:4000/v1',
            models: [{ id: 'm', name: 'M' }],
          },
        }),
        JSON.stringify({ method: 'none' }),
      );

    expect((await getCustomProvider('legacy-loopback'))?.auth).toEqual({ method: 'none' });
  });

  it('materializes the historical Pi Chat default only when reading legacy records', async () => {
    mountDb();
    const storedRuntimes = JSON.stringify({
      pi: {
        baseUrl: 'http://127.0.0.1:11434/v1',
        models: [
          { id: 'inherited', name: 'Inherited' },
          { id: 'explicit', name: 'Explicit', piApi: 'openai-responses' },
        ],
      },
    });
    raw!
      .prepare(
        `INSERT INTO custom_providers
        (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 0, 1, 1)`,
      )
      .run('legacy-pi', 'Legacy Pi', storedRuntimes);

    const loaded = await getCustomProvider('legacy-pi');
    expect(loaded?.runtimes.pi).toMatchObject({
      wireProtocol: 'openai-chat',
      models: [
        { id: 'inherited', name: 'Inherited' },
        { id: 'explicit', name: 'Explicit', piApi: 'openai-responses' },
      ],
    });
    expect(
      raw!.prepare('SELECT runtimes FROM custom_providers WHERE id = ?').get('legacy-pi'),
    ).toEqual({ runtimes: storedRuntimes });
  });

  it('round-trips a validated exact inference request path', async () => {
    mountDb();
    await createCustomProvider({
      ...valid,
      runtimes: {
        codex: {
          ...valid.runtimes.codex!,
          requestPath: '/tenant/acme/v2/infer?stream=1',
        },
      },
    });
    expect((await getCustomProvider('openrouter'))?.runtimes.codex?.requestPath).toBe(
      '/tenant/acme/v2/infer?stream=1',
    );
  });

  it('round-trips a validated model-specific route', async () => {
    mountDb();
    await createCustomProvider({
      ...valid,
      runtimes: {
        codex: {
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          wireProtocol: 'openai-chat',
          models: [
            {
              id: 'glm-5.3',
              name: 'GLM-5.3',
              route: {
                baseUrl: 'https://open.bigmodel.cn/api/v1',
                wireProtocol: 'openai-responses',
              },
            },
          ],
        },
      },
    });

    expect((await getCustomProvider('openrouter'))?.runtimes.codex?.models[0]?.route).toEqual({
      baseUrl: 'https://open.bigmodel.cn/api/v1',
      wireProtocol: 'openai-responses',
    });
  });

  it('strips requestPath from Pi native runtime records', async () => {
    mountDb();
    await createCustomProvider({
      ...valid,
      runtimes: {
        pi: {
          ...valid.runtimes.codex!,
          requestPath: '/ignored-by-pi',
        },
      },
    });

    expect((await getCustomProvider('openrouter'))?.runtimes.pi?.requestPath).toBeUndefined();
  });

  it.each([
    '//evil.example/infer',
    '/infer#fragment',
    '/infer\r\nx: y',
    '/my path',
    '/infer\tmode',
    '/infer\u0000mode',
    '/模型',
    'responses',
  ])('rejects unsafe or non-path requestPath %s', (requestPath) => {
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: {
          codex: { ...valid.runtimes.codex!, requestPath },
        },
      }).ok,
    ).toBe(false);
  });

  it.each(['openai-chat', 'openai-responses', 'anthropic-messages'] as const)('accepts Claude portable protocol %s through its native or bridge path', wireProtocol => {
    expect(
      validateCustomProviderConfig({
        ...valid,
        runtimes: {
          'claude-code': {
            baseUrl: 'https://v.ai/chat',
            wireProtocol,
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }).ok,
    ).toBe(true);
  });

  it('update returns null when row absent', async () => {
    mountDb();
    expect(await updateCustomProvider('ghost', valid)).toBeNull();
  });

  it('still saves when updated_at holds a non-numeric value', async () => {
    mountDb();
    await createCustomProvider(valid, 1_000);
    raw!
      .prepare('UPDATE custom_providers SET updated_at = ? WHERE id = ?')
      .run('2026-08-19T01:45:07.003Z', 'openrouter');
    expect(
      raw!
        .prepare("SELECT typeof(updated_at) AS t FROM custom_providers WHERE id = 'openrouter'")
        .get(),
    ).toEqual({ t: 'text' });

    const updated = await updateCustomProvider(
      'openrouter',
      { ...valid, name: 'Recovered' },
      5_000,
    );

    expect(updated?.name).toBe('Recovered');
    expect((await getCustomProvider('openrouter'))?.name).toBe('Recovered');
    const row = raw!
      .prepare(
        "SELECT updated_at AS updatedAt, typeof(updated_at) AS t FROM custom_providers WHERE id = 'openrouter'",
      )
      .get() as { updatedAt: number; t: string };
    expect(row.t).toBe('integer');
    expect(row.updatedAt).toBe(5_000);
  });

  it('keeps the optimistic-lock bump strictly increasing when the clock does not advance', async () => {
    mountDb();
    await createCustomProvider(valid, 9_000);
    await updateCustomProvider('openrouter', { ...valid, name: 'Same tick' }, 1_000);
    const row = raw!
      .prepare("SELECT updated_at AS updatedAt FROM custom_providers WHERE id = 'openrouter'")
      .get() as { updatedAt: number };
    expect(row.updatedAt).toBe(9_001);
  });

  it('recovers a non-numeric updated_at through the snapshot-guarded write too', async () => {
    mountDb();
    await createCustomProvider(valid, 1_000);
    const snapshot = await getCustomProvider('openrouter');
    raw!
      .prepare('UPDATE custom_providers SET updated_at = ? WHERE id = ?')
      .run('not-a-timestamp', 'openrouter');

    expect(
      await updateCustomProviderIfUnchanged(
        'openrouter',
        snapshot!,
        { ...snapshot!, name: 'Discovered' },
        7_000,
      ),
    ).toBe(true);
    const row = raw!
      .prepare(
        "SELECT updated_at AS updatedAt, typeof(updated_at) AS t FROM custom_providers WHERE id = 'openrouter'",
      )
      .get() as { updatedAt: number; t: string };
    expect(row.t).toBe('integer');
    expect(row.updatedAt).toBe(7_000);
  });

  it('isolates data per db file (account switch = new db)', async () => {
    mountDb();
    await createCustomProvider(valid);
    expect(await listCustomProviders()).toHaveLength(1);
    if (client) clearCurrentDbClient(client);
    raw?.close();
    mountDb();
    expect(await listCustomProviders()).toEqual([]);
  });

  it('CAS: MAX_SAFE_INTEGER seed — writer B succeeds, stale reader A is rejected', async () => {
    mountDb();

    raw!
      .prepare(
        `INSERT INTO custom_providers
        (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'max-cas',
        'MaxCAS',
        JSON.stringify(valid.runtimes),
        null,
        0,
        1,
        Number.MAX_SAFE_INTEGER,
      );

    const versionA = (
      raw!
        .prepare('SELECT updated_at AS updatedAt FROM custom_providers WHERE id = ?')
        .get('max-cas') as { updatedAt: number }
    ).updatedAt;
    expect(versionA).toBe(Number.MAX_SAFE_INTEGER);

    const readerA = await getCustomProvider('max-cas');
    expect(readerA).not.toBeNull();

    await updateCustomProvider(
      'max-cas',
      {
        ...valid,
        id: 'max-cas',
        name: 'MaxCAS Edited by B',
      },
      1_700_000_000_000,
    );

    const versionB = (
      raw!
        .prepare('SELECT updated_at AS updatedAt FROM custom_providers WHERE id = ?')
        .get('max-cas') as { updatedAt: number }
    ).updatedAt;
    expect(versionB).not.toBe(Number.MAX_SAFE_INTEGER);
    expect(versionB).not.toBe(versionA);

    const afterB = await getCustomProvider('max-cas');
    expect(afterB).not.toBeNull();
    expect(afterB!.name).toBe('MaxCAS Edited by B');

    const staleResult = await updateCustomProviderIfUnchanged(
      'max-cas',
      readerA!,
      { ...readerA!, name: 'Stale A overwrite' },
      1_700_000_010_000,
    );
    expect(staleResult).toBe(false);

    const final_ = await getCustomProvider('max-cas');
    expect(final_).not.toBeNull();
    expect(final_!.name).toBe('MaxCAS Edited by B');
  });

  it('CAS: normal seed — writer B succeeds, stale reader A is rejected', async () => {
    mountDb();

    raw!
      .prepare(
        `INSERT INTO custom_providers
        (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('normal-cas', 'NormalCAS', JSON.stringify(valid.runtimes), null, 0, 1, 1000);

    const versionA = (
      raw!
        .prepare('SELECT updated_at AS updatedAt FROM custom_providers WHERE id = ?')
        .get('normal-cas') as { updatedAt: number }
    ).updatedAt;
    expect(versionA).toBe(1000);

    const readerA = await getCustomProvider('normal-cas');
    expect(readerA).not.toBeNull();

    await updateCustomProvider(
      'normal-cas',
      {
        ...valid,
        id: 'normal-cas',
        name: 'NormalCAS Edited by B',
      },
      2000,
    );

    const versionB = (
      raw!
        .prepare('SELECT updated_at AS updatedAt FROM custom_providers WHERE id = ?')
        .get('normal-cas') as { updatedAt: number }
    ).updatedAt;
    expect(versionB).not.toBe(versionA);

    const staleResult = await updateCustomProviderIfUnchanged(
      'normal-cas',
      readerA!,
      { ...readerA!, name: 'Stale A overwrite' },
      3000,
    );
    expect(staleResult).toBe(false);

    const final_ = await getCustomProvider('normal-cas');
    expect(final_).not.toBeNull();
    expect(final_!.name).toBe('NormalCAS Edited by B');
  });
});

describe('supplier metadata persistence', () => {
  it('refreshes supplier facts without converting them into explicit user preferences', async () => {
    mountDb();
    const metadata = { name: 'Supplier', contextWindow: 1000, supportsImageInput: true };
    await createCustomProvider({
      ...valid,
      runtimes: {
        codex: {
          ...valid.runtimes.codex!,
          models: [
            {
              id: 'model',
              name: 'My label',
              mode: 'audio_speech',
              modalities: { input: ['text'], output: ['audio'] },
              nameExplicit: true,
              contextWindow: 2000,
              supportsImageInput: false,
              discoveredMetadata: metadata,
              discoveredCost: { input: 0.7, output: 1.4, cacheRead: 0 },
            },
          ],
        },
      },
    });
    const saved = await getCustomProvider(valid.id);
    expect(saved?.runtimes.codex?.models[0]).toMatchObject({
      mode: 'audio_speech',
      modalities: { input: ['text'], output: ['audio'] },
      nameExplicit: true,
      contextWindow: 2000,
      supportsImageInput: false,
      discoveredMetadata: metadata,
              discoveredCost: { input: 0.7, output: 1.4, cacheRead: 0 },
    });
    const next = {
      ...saved!,
      runtimes: {
        codex: {
          ...saved!.runtimes.codex!,
          models: [
            {
              ...saved!.runtimes.codex!.models[0],
              discoveredMetadata: { ...metadata, contextWindow: 3000 },
            },
          ],
        },
      },
    };
    await updateCustomProvider(valid.id, next);
    expect((await getCustomProvider(valid.id))?.runtimes.codex?.models[0]).toMatchObject({
      name: 'My label',
      contextWindow: 2000,
      supportsImageInput: false,
      discoveredMetadata: { contextWindow: 3000 },
    });
    await updateCustomProvider(valid.id, {
      ...next, runtimes: { codex: { ...next.runtimes.codex, baseUrl: 'https://different.example/v1' } },
    });
    const moved = (await getCustomProvider(valid.id))?.runtimes.codex?.models[0];
    expect(moved?.discoveredCost).toBeUndefined();
    expect(moved?.contextWindow).toBe(2000);

  });
});


it('persists and reloads Google runtime/model routes without converting them to Chat', async () => {
  mountDb();
  const config: CustomProviderConfig = { id: 'google-roundtrip', name: 'Google', runtimes: {
    pi: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai', models: [{
      id: 'new-gemini', name: 'Gemini', api: 'google-generative-ai',
      route: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai' },
    }] },
  } };
  await createCustomProvider(config);
  expect((await getCustomProvider(config.id))?.runtimes).toEqual(config.runtimes);
});


describe('imported capability persistence', () => {
  it('round-trips every shared field and explicit false through storage for all engines', async () => {
    mountDb();
    const model = { id: 'gpt-7-sol', name: 'Seven', nativeApi: 'openai-responses' as const,
      contextWindow: 128000, contextWindowMax: 1000000, maxOutputTokens: 32000,
      supportsFastMode: false, supportsImageInput: false, supportsToolCalls: false,
      reasoning: false, efforts: [], defaultEffort: null, reasoningRequired: false,
      defaultEnabled: false, modalities: { input: ['text'], output: ['text'] },
      discoveredMetadata: { supportsFastMode: true, efforts: ['high'] as ['high'] },
    };
    const runtime = { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses' as const, models: [model] };
    await createCustomProvider({ id: 'all-fields', name: 'All fields', runtimes: {
      'claude-code': runtime, codex: runtime, pi: runtime,
    } });
    const stored = await getCustomProvider('all-fields');
    for (const agent of ['claude-code', 'codex', 'pi'] as const)
      expect(stored?.runtimes[agent]?.models[0]).toEqual(model);
  });
});

describe('Magpie source snapshot persistence and endpoint invalidation', () => {
  const magpieConfig = (): CustomProviderConfig => ({ id: 'magpie-source', name: 'Magpie', auth: { method: 'none' },
    runtimes: { pi: { wireProtocol: 'openai-chat', baseUrl: 'http://127.0.0.1:3425/v1', modelsUrl: 'http://127.0.0.1:3425/v1/models',
      models: [{ id: 'a/gpt-5.5', name: 'GPT', discoveredSource: { kind: 'magpie', providerId: 'A', label: 'GPT · Supplier A', discoveredName: 'GPT' } }] } } });
  it('retains connection-local sources through real normalization, DB reload and catalog projection', async () => {
    mountDb();
    const config = magpieConfig();
    expect(validateCustomProviderConfig(config).ok).toBe(true);
    await createCustomProvider(config);
    const restored = (await getCustomProvider(config.id))!;
    expect(restored.runtimes.pi!.models[0].discoveredSource).toEqual(config.runtimes.pi!.models[0].discoveredSource);
    expect(buildUserProvider(restored).models.pi![0].discoveredSource).toEqual(config.runtimes.pi!.models[0].discoveredSource);
    await updateCustomProvider(config.id, { ...restored, name: 'Renamed connection' });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource?.providerId).toBe('A');
  });
  it.each(['baseUrl', 'modelsUrl'] as const)('invalidates the source on a %s edit before any new discovery succeeds', async field => {
    mountDb();
    const config = magpieConfig();
    await createCustomProvider(config);
    const runtime = { ...config.runtimes.pi!, [field]: 'http://127.0.0.1:9999/v1/models' };
    await updateCustomProvider(config.id, { ...config, runtimes: { pi: runtime } });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });
  it('invalidates the source when a single model is routed to another endpoint', async () => {
    mountDb();
    const config = magpieConfig();
    await createCustomProvider(config);
    const runtime = config.runtimes.pi!;
    await updateCustomProvider(config.id, { ...config, runtimes: { pi: {
      ...runtime, models: runtime.models.map(model => ({ ...model, route: {
        baseUrl: 'http://127.0.0.1:9999/v1', wireProtocol: 'openai-chat' as const,
      } })),
    } } });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });
});

describe('custom provider zero-row deletion guard', () => {
  it('returns null from updateCustomProvider when a non-native provider is deleted before UPDATE', async () => {
    mountDb();
    const config: CustomProviderConfig = {
      id: 'deleted-non-native',
      name: 'Original',
      runtimes: {
        codex: {
          baseUrl: 'https://u1.example/v1',
          models: [{ id: 'm1', name: 'M1' }],
        },
      },
    };
    await createCustomProvider(config);
    let ready!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { ready = resolve; });
    const release = new Promise<void>((resolve) => { resume = resolve; });
    const update = client!.drizzle.update.bind(client!.drizzle);
    const spy = vi.spyOn(client!.drizzle, 'update').mockImplementationOnce((...args: Parameters<typeof update>) => {
      const builder = update(...args);
      const set = builder.set.bind(builder);
      builder.set = (...values: Parameters<typeof set>) => {
        const query = set(...values);
        const where = query.where.bind(query);
        query.where = (...whereArgs: Parameters<typeof where>) => {
          const filtered = where(...whereArgs);
          const run = filtered.run.bind(filtered);
          filtered.run = (async () => {
            ready();
            await release;
            return run();
          }) as unknown as typeof filtered.run;
          return filtered;
        };
        return query;
      };
      return builder;
    });
    try {
      const saving = updateCustomProvider(config.id, { ...config, name: 'After Delete' });
      await paused;
      await deleteCustomProvider(config.id);
      resume();
      expect(await saving).toBeNull();
      expect(await getCustomProvider(config.id)).toBeNull();
    } finally {
      resume();
      spy.mockRestore();
    }
  });

  it('renames only name and advances updated_at while keeping concurrent runtime and model edits', async () => {
    mountDb();
    const config: CustomProviderConfig = {
      id: 'atomic-rename',
      name: 'A',
      runtimes: {
        codex: {
          baseUrl: 'https://u1.example/v1',
          catalogPresetId: 'openrouter',
          models: [{ id: 'm1', name: 'M1' }],
        },
      },
    };
    await createCustomProvider(config, 1_000);
    await updateCustomProvider(
      config.id,
      {
        ...config,
        runtimes: {
          codex: {
            baseUrl: 'https://u2.example/v1',
            catalogPresetId: 'openrouter',
            models: [
              { id: 'm2', name: 'M2' },
              { id: 'm3', name: 'M3' },
            ],
          },
        },
      },
      5_000,
    );
    expect(await renameCustomProvider(config.id, '  B  ', 2_000)).toBe(true);
    const stored = await getCustomProvider(config.id);
    expect(stored).toMatchObject({
      id: 'atomic-rename',
      name: 'B',
      runtimes: {
        codex: {
          baseUrl: 'https://u2.example/v1',
          catalogPresetId: 'openrouter',
          models: [
            { id: 'm2', name: 'M2' },
            { id: 'm3', name: 'M3' },
          ],
        },
      },
    });
    const row = raw!.prepare('SELECT updated_at FROM custom_providers WHERE id = ?').get(config.id) as {
      updated_at: number;
    };
    expect(row.updated_at).toBe(5_001);
    expect(await renameCustomProvider(config.id, '   ', 6_000)).toBe(false);
    expect(await renameCustomProvider('missing-provider', 'B', 6_000)).toBe(false);
  });

  it('recovers non-numeric updated_at and enforces assertWritable through the runtime database proxy', async () => {
    const worker = await createDbClient({ useInlineWorker: true });
    try {
      for (const statement of CREATE_SQL.split(';').map((part) => part.trim()).filter(Boolean)) {
        await worker.exec(statement);
      }
      setCurrentDbClient(worker, 'test-user');
      await worker.exec(
        `INSERT INTO custom_providers (id, name, runtimes, auth, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['proxy-rename', 'Old', JSON.stringify(valid.runtimes), null, 0, 1, '2026-08-19T01:45:07Z'],
      );
      await expect(
        renameCustomProvider('proxy-rename', 'Blocked', 4_000, {
          assertWritable: () => {
            throw new Error('owner changed');
          },
        }),
      ).rejects.toThrow('owner changed');
      expect((await getCustomProvider('proxy-rename'))?.name).toBe('Old');
      expect(await renameCustomProvider('proxy-rename', 'Allowed', 4_000, { assertWritable: () => {} })).toBe(true);
      expect((await getCustomProvider('proxy-rename'))?.name).toBe('Allowed');
      const row = await worker.queryOne<{ updated_at: number }>(
        'SELECT updated_at FROM custom_providers WHERE id = ?',
        ['proxy-rename'],
      );
      expect(row?.updated_at).toBe(4_000);
    } finally {
      clearCurrentDbClient(worker);
      await worker.dispose();
    }
  });
});
