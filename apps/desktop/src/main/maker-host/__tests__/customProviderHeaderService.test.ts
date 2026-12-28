import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, type AgentKind, type CustomProviderConfig } from '@cindy/model-providers';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import * as customProviderStore from '../custom-provider-store.js';
import { createCustomProviderHeaderService } from '../customProviderHeaderService.js';
import { createPiAuthAdapter } from '../pi-auth.js';
import { createProviderMutationCore } from '../../maker-ipc/providerMutationCore.js';
import { UNRECOVERABLE_PROVIDER_CREDENTIAL } from '../../secrets/providerCredentialState.js';

const CREATE_PROVIDERS_SQL = `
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

let rawDb: Database.Database | null = null;
let dbClient: DbClient | null = null;

function mountProvidersDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(CREATE_PROVIDERS_SQL);
  rawDb = db;
  dbClient = {
    query: async () => [],
    queryOne: async () => undefined,
    exec: async (sql, params = []) => db.prepare(sql).run(...params),
    tx: async () => {
      throw new Error('tx not used');
    },
    drizzle: drizzle(db, { schema }),
    vecAvailable: false,
    dispose: async () => {},
  };
  setCurrentDbClient(dbClient, 'owner-1');
  return db;
}

afterEach(() => {
  if (dbClient) clearCurrentDbClient(dbClient);
  rawDb?.close();
  dbClient = null;
  rawDb = null;
});

function makeProvider(
  id: string,
  runtimes: CustomProviderConfig['runtimes'],
): CustomProviderConfig {
  return {
    id,
    name: id,
    auth: { method: 'apiKey' },
    runtimes,
  };
}

describe('customProviderHeaderService per-provider legacy migration isolation', () => {
  it('isolates a provider whose legacy header encryption fails without dropping Ollama or healthy providers', async () => {
    const storedRows: CustomProviderConfig[] = [
      makeProvider('ollama', {
        pi: { baseUrl: 'http://127.0.0.1:11434', models: [] },
      }),
      makeProvider('legacy-broken', {
        pi: {
          baseUrl: 'https://legacy.example.invalid/v1',
          models: [],
          headers: { Authorization: 'Bearer invalid-legacy-secret' },
        },
        codex: {
          baseUrl: 'https://legacy.example.invalid/codex',
          models: [],
        },
      }),
      makeProvider('healthy-custom', {
        pi: { baseUrl: 'https://healthy.example.invalid/v1', models: [] },
      }),
    ];
    const secureHeaders = new Map<string, Record<string, string>>([
      ['healthy-custom:pi', { 'X-Healthy': 'invalid-healthy-header' }],
    ]);
    let encryptionAvailable = false;
    const updateCustomProvider = vi.fn(async (id: string, next: CustomProviderConfig) => {
      const idx = storedRows.findIndex((row) => row.id === id);
      if (idx === -1) return null;
      storedRows[idx] = structuredClone(next);
      return structuredClone(next);
    });

    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (id, agent) =>
        secureHeaders.has(`${id}:${agent}`) ? { ...secureHeaders.get(`${id}:${agent}`)! } : null,
      removeCustomProviderHeaders: (id, agent) => {
        secureHeaders.delete(`${id}:${agent}`);
        return { success: true };
      },
      storeCustomProviderHeaders: (id, agent, value) => {
        if (!encryptionAvailable) return false;
        secureHeaders.set(`${id}:${agent}`, { ...value });
        return true;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider,
      getCurrentDbClientUserId: () => 'owner-1',
    });

    const first = await service.listCustomProvidersWithSecureHeaders();
    expect(first.map((provider) => provider.id)).toEqual(['ollama', 'legacy-broken', 'healthy-custom']);
    expect(first[0]?.runtimes.pi).toEqual({ baseUrl: 'http://127.0.0.1:11434', models: [] });
    expect(first[1]?.runtimes.pi).toEqual({
      baseUrl: 'https://legacy.example.invalid/v1',
      models: [],
      headersState: 'unknown',
    });
    expect(first[1]?.runtimes.pi?.headers).toBeUndefined();
    expect(first[1]?.runtimes.codex?.headersState).toBeUndefined();
    expect(first[2]?.runtimes.pi).toEqual({
      baseUrl: 'https://healthy.example.invalid/v1',
      models: [],
      headers: { 'X-Healthy': 'invalid-healthy-header' },
      headersState: 'configured',
    });
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(storedRows[1]?.runtimes.pi?.headers).toEqual({
      Authorization: 'Bearer invalid-legacy-secret',
    });

    encryptionAvailable = true;
    const recovered = await service.listCustomProvidersWithSecureHeaders();
    expect(updateCustomProvider).toHaveBeenCalledTimes(1);
    expect(recovered[1]?.runtimes.pi).toEqual({
      baseUrl: 'https://legacy.example.invalid/v1',
      models: [],
      headers: { Authorization: 'Bearer invalid-legacy-secret' },
      headersState: 'configured',
    });
    expect(storedRows[1]?.runtimes.pi?.headers).toBeUndefined();
  });

  it('rolls back earlier agent writes when a second agent fails with an unrecoverable existing credential and isolates only that provider', async () => {
    const storedRows: CustomProviderConfig[] = [
      makeProvider('multi-agent-legacy', {
        'claude-code': {
          baseUrl: 'https://multi.example.invalid/claude',
          models: [],
          headers: { 'X-Claude': 'invalid-claude-secret' },
        },
        pi: {
          baseUrl: 'https://multi.example.invalid/pi',
          models: [],
          headers: { 'X-Pi': 'invalid-pi-secret' },
        },
      }),
      makeProvider('ollama', {
        pi: { baseUrl: 'http://127.0.0.1:11434', models: [] },
      }),
    ];
    const secureHeaders = new Map<string, Record<string, string>>();
    const updateCustomProvider = vi.fn(async () => null);

    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (id, agent) => {
        if (id === 'multi-agent-legacy' && agent === 'pi') {
          return UNRECOVERABLE_PROVIDER_CREDENTIAL;
        }
        return secureHeaders.has(`${id}:${agent}`) ? { ...secureHeaders.get(`${id}:${agent}`)! } : null;
      },
      removeCustomProviderHeaders: (id, agent) => {
        secureHeaders.delete(`${id}:${agent}`);
        return { success: true };
      },
      storeCustomProviderHeaders: (id, agent, value) => {
        secureHeaders.set(`${id}:${agent}`, { ...value });
        return true;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider,
      getCurrentDbClientUserId: () => 'owner-1',
    });

    const listed = await service.listCustomProvidersWithSecureHeaders();
    expect(listed.map((provider) => provider.id)).toEqual(['multi-agent-legacy', 'ollama']);
    expect(listed[0]?.runtimes['claude-code']?.headersState).toBe('unknown');
    expect(listed[0]?.runtimes['claude-code']?.headers).toBeUndefined();
    expect(listed[0]?.runtimes.pi?.headersState).toBe('unknown');
    expect(listed[0]?.runtimes.pi?.headers).toBeUndefined();
    expect(secureHeaders.has('multi-agent-legacy:claude-code')).toBe(false);
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(storedRows[0]?.runtimes['claude-code']?.headers).toEqual({
      'X-Claude': 'invalid-claude-secret',
    });
    expect(storedRows[0]?.runtimes.pi?.headers).toEqual({ 'X-Pi': 'invalid-pi-secret' });
  });

  it('still rejects the list when the active owner changes during migration', async () => {
    let owner: string | null = 'owner-1';
    const storedRows: CustomProviderConfig[] = [
      makeProvider('legacy', {
        pi: {
          baseUrl: 'https://legacy.example.invalid/v1',
          models: [],
          headers: { Authorization: 'Bearer invalid-secret' },
        },
      }),
    ];
    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: () => null,
      removeCustomProviderHeaders: () => ({ success: true }),
      storeCustomProviderHeaders: () => {
        owner = 'owner-2';
        return false;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider: async (_id: string, next: CustomProviderConfig) => next,
      getCurrentDbClientUserId: () => owner,
    });

    await expect(service.listCustomProvidersWithSecureHeaders()).rejects.toThrow();
  });

  it('propagates non-credential update errors without silently swallowing database scrub failures', async () => {
    const storedRows: CustomProviderConfig[] = [
      makeProvider('legacy', {
        pi: {
          baseUrl: 'https://legacy.example.invalid/v1',
          models: [],
          headers: { Authorization: 'Bearer invalid-secret' },
        },
      }),
    ];
    const secureHeaders = new Map<AgentKind, Record<string, string>>();
    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (_id, agent) =>
        secureHeaders.get(agent as AgentKind) ?? null,
      removeCustomProviderHeaders: (_id, agent) => {
        secureHeaders.delete(agent as AgentKind);
        return { success: true };
      },
      storeCustomProviderHeaders: (_id, agent, value) => {
        secureHeaders.set(agent as AgentKind, { ...value });
        return true;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider: async () => {
        throw new Error('transient scrub failure');
      },
      getCurrentDbClientUserId: () => 'owner-1',
    });

    await expect(service.listCustomProvidersWithSecureHeaders()).rejects.toThrow(
      'transient scrub failure',
    );
    expect(secureHeaders.has('pi')).toBe(false);
  });
});

describe('providerMutationCore unmigrated legacy provider headers', () => {
  const legacyHeaders = { Authorization: 'Bearer invalid-legacy-secret' };

  function buildCore(options: {
    encryptionAvailable: () => boolean;
    secureHeaders: Map<string, Record<string, string> | typeof UNRECOVERABLE_PROVIDER_CREDENTIAL>;
    holdStopsWrites?: boolean;
  }) {
    const headerService = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (id, agent) => {
        const value = options.secureHeaders.get(`${id}:${agent}`);
        if (value === UNRECOVERABLE_PROVIDER_CREDENTIAL) return value;
        return value ? { ...value } : null;
      },
      removeCustomProviderHeaders: (id, agent) => {
        options.secureHeaders.delete(`${id}:${agent}`);
        return { success: true };
      },
      storeCustomProviderHeaders: (id, agent, value) => {
        if (!options.encryptionAvailable()) return false;
        options.secureHeaders.set(`${id}:${agent}`, { ...value });
        return true;
      },
      listCustomProviders: customProviderStore.listCustomProviders,
      updateCustomProvider: customProviderStore.updateCustomProvider,
      getCurrentDbClientUserId: () => 'owner-1',
    });

    const core = createProviderMutationCore(
      {
        listProviders: async () => [],
        isOrganizationManagedProviderId: () => false,
        refreshCatalog: async () => {},
        beginRouteMutation: () => () => {},
        broadcastChanged: () => {},
        stageClearProviderOrder: () => () => true,
        stageClearRemoteProviderAccess: () => () => true,
        listPresets: () => [],
        getModelCatalog: () => ({ modelRegistry: BUNDLED_CATALOG.modelRegistry, presets: [] }),
        oauthCancel: () => {},
        removeOAuthCredentials: () => () => true,
        readCustomProviderKeyForMutation: () => null,
        storeCustomProviderKey: () => true,
        removeCustomProviderKey: () => ({ success: true }),
        readCustomProviderHeadersForMutation: (id, agent) => {
          const value = options.secureHeaders.get(`${id}:${agent}`);
          if (value === UNRECOVERABLE_PROVIDER_CREDENTIAL) return value;
          return value ? { ...value } : null;
        },
        storeCustomProviderHeaders: (id, agent, value) => {
          if (!options.encryptionAvailable()) return false;
          options.secureHeaders.set(`${id}:${agent}`, { ...value });
          return true;
        },
        removeCustomProviderHeaders: (id, agent) => {
          options.secureHeaders.delete(`${id}:${agent}`);
          return { success: true };
        },
        broadcastPricingChanged: () => {},
      },
      {
        store: customProviderStore,
        customProviderRuntimeAgents: headerService.CUSTOM_PROVIDER_RUNTIME_AGENTS,
        splitCustomProviderHeaders: headerService.splitCustomProviderHeaders,
        buildModelsFetchRequest: () => {
          throw new Error('unused');
        },
        withAvailabilityPolicyMutation: async (_providerId, work) => work(),
        enqueueDisableWrite: async (run) => run(),
        bindGeminiImageConnection: async () => {},
        geminiImageConnectionId: () => null,
        notifyManagedOllamaRemoved: () => {},
        stopManagedLlamaCppService: async () => {},
        readProviderConnectionIcons: () => ({}),
        setProviderConnectionIcon: async () => {},
        readProviderPresentation: () => ({}),
        setProviderPresentation: async () => {},
        writeProviderGroup: async () => null,
        pruneProviderGroupBindings: async () => {},
        detachRemovedProviders: async () => {},
        ...(options.holdStopsWrites
          ? { holdStopsWrites: { refusedAfterWrite: () => false } }
          : {}),
      },
    );

    return { core, headerService };
  }

  it.each([false, true])(
    'preserves unmigrated legacy headers on name-only saves when encryption is unavailable and migrates them once recovered (holdStopsWrites=%s)',
    async (holdStopsWrites) => {
      const db = mountProvidersDb();
      const baseRuntime = {
        baseUrl: 'https://legacy.example.invalid/v1',
        wireProtocol: 'openai-chat' as const,
        models: [{ id: 'gpt-test', name: 'GPT Test' }],
      };
      await customProviderStore.createCustomProvider({
        id: 'legacy-save',
        name: 'Legacy Original',
        auth: { method: 'apiKey' },
        runtimes: { pi: baseRuntime },
      });
      db.prepare('UPDATE custom_providers SET runtimes = ? WHERE id = ?').run(
        JSON.stringify({ pi: { ...baseRuntime, headers: legacyHeaders } }),
        'legacy-save',
      );

      let encryptionAvailable = false;
      const secureHeaders = new Map<
        string,
        Record<string, string> | typeof UNRECOVERABLE_PROVIDER_CREDENTIAL
      >();
      const { core } = buildCore({
        encryptionAvailable: () => encryptionAvailable,
        secureHeaders,
        holdStopsWrites,
      });

      const nameOnlyEdit: CustomProviderConfig = {
        id: 'legacy-save',
        name: 'Legacy Renamed',
        auth: { method: 'apiKey' },
        runtimes: { pi: baseRuntime },
      };

      await expect(core.updateCustomProvider(nameOnlyEdit, {}, {})).rejects.toThrow();
      const afterFailedSave = await customProviderStore.getCustomProvider('legacy-save');
      expect(afterFailedSave?.name).toBe('Legacy Original');
      expect(afterFailedSave?.runtimes.pi?.headers).toEqual(legacyHeaders);

      encryptionAvailable = true;
      await expect(core.updateCustomProvider(nameOnlyEdit, {}, {})).resolves.toMatchObject({ ok: true });
      const afterRecoveredSave = await customProviderStore.getCustomProvider('legacy-save');
      expect(afterRecoveredSave?.name).toBe('Legacy Renamed');
      expect(afterRecoveredSave?.runtimes.pi?.headers).toBeUndefined();
      expect(secureHeaders.get('legacy-save:pi')).toEqual(legacyHeaders);
    },
  );

  it('rejects name-only saves when unmigrated legacy headers coexist with an unrecoverable secure header record and merges legacy headers on explicit merge', async () => {
    const db = mountProvidersDb();
    const baseRuntime = {
      baseUrl: 'https://legacy.example.invalid/v1',
      wireProtocol: 'openai-chat' as const,
      models: [{ id: 'gpt-test', name: 'GPT Test' }],
    };
    await customProviderStore.createCustomProvider({
      id: 'legacy-merge',
      name: 'Legacy Original',
      auth: { method: 'apiKey' },
      runtimes: { pi: baseRuntime },
    });
    db.prepare('UPDATE custom_providers SET runtimes = ? WHERE id = ?').run(
      JSON.stringify({ pi: { ...baseRuntime, headers: legacyHeaders } }),
      'legacy-merge',
    );

    const secureHeaders = new Map<
      string,
      Record<string, string> | typeof UNRECOVERABLE_PROVIDER_CREDENTIAL
    >([['legacy-merge:pi', UNRECOVERABLE_PROVIDER_CREDENTIAL]]);
    const { core } = buildCore({
      encryptionAvailable: () => true,
      secureHeaders,
    });

    await expect(
      core.updateCustomProvider(
        {
          id: 'legacy-merge',
          name: 'Renamed',
          auth: { method: 'apiKey' },
          runtimes: { pi: baseRuntime },
        },
        {},
        {},
      ),
    ).rejects.toThrow();
    expect(secureHeaders.get('legacy-merge:pi')).toBe(UNRECOVERABLE_PROVIDER_CREDENTIAL);
    expect((await customProviderStore.getCustomProvider('legacy-merge'))?.runtimes.pi?.headers).toEqual(
      legacyHeaders,
    );

    secureHeaders.clear();
    await expect(
      core.updateCustomProvider(
        {
          id: 'legacy-merge',
          name: 'Merged',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              ...baseRuntime,
              headers: { 'X-Trace': 'invalid-trace-header' },
            },
          },
        },
        {},
        { mergeExistingHeaderAgents: ['pi'] },
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(secureHeaders.get('legacy-merge:pi')).toEqual({
      Authorization: 'Bearer invalid-legacy-secret',
      'X-Trace': 'invalid-trace-header',
    });
    expect((await customProviderStore.getCustomProvider('legacy-merge'))?.runtimes.pi?.headers).toBeUndefined();
  });
});

describe('Pi auth adapter unreadable headers guard', () => {
  it('treats custom providers with headersState unknown as unauthenticated even when an API key is readable', async () => {
    const adapter = createPiAuthAdapter({
      subscriptionAccountKind: () => null,
      subscriptionAccountState: () => ({ authenticated: false, authSource: 'oauth' }),
      isOpenAiSubscriptionProviderId: () => false,
      desktopCodexAuthAdapter: { getState: async () => ({ authenticated: false }) },
      hasGrokOAuthLogin: () => false,
      listCustomProvidersWithSecureHeaders: async () => [
        makeProvider('broken-headers', {
          pi: {
            baseUrl: 'https://broken.example.invalid/v1',
            wireProtocol: 'openai-chat',
            headersState: 'unknown',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        }),
      ],
      readCustomProviderKey: () => 'invalid-readable-key',
      readCachedGenericOAuthAccessToken: () => null,
      readClaudeApiKey: () => null,
    });

    await expect(adapter.getState({ providerId: 'broken-headers' })).resolves.toEqual({
      authenticated: false,
      errorReason: 'pi_native_headers_unreadable',
    });
  });
});
