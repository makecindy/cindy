import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';

import type { Catalog, ProviderView } from '@cindy/model-providers';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { makerModelSettingsIpcBindings } from './maker-model-settings.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { customProviders } from '../../../desktop/src/main/localDb/schema.ts';
import {
  createCustomProvider,
  deleteCustomProvider,
  getCustomProvider,
  updateCustomProvider,
} from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import {
  getHostProviderPresentationStore,
  readProviderConnectionIcons,
  readProviderPresentation,
  setProviderConnectionIcon,
} from '../../../desktop/src/main/maker-host/provider-presentation-store.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 60_000;

function createCustomProvidersTable(sqlite: Database.Database): void {
  sqlite.exec(
    `CREATE TABLE "${getTableName(customProviders)}" (${Object.values(getTableColumns(customProviders))
      .map((column) => `"${column.name}" ${column.getSQLType()}`)
      .join(',')})`,
  );
}

function wrapDrizzleForPause(
  baseDrizzle: DbClient['drizzle'],
  getHook: () => (() => Promise<void>) | null,
  preSend?: () => void,
): DbClient['drizzle'] {
  return new Proxy(baseDrizzle, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'update' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (...updateArgs: unknown[]) => {
        const builder = value.apply(target, updateArgs) as {
          set: (...setArgs: unknown[]) => {
            where: (...whereArgs: unknown[]) => {
              run: () => unknown;
            };
          };
        };
        const origSet = builder.set.bind(builder);
        builder.set = (...setArgs: unknown[]) => {
          const setBuilder = origSet(...setArgs);
          const origWhere = setBuilder.where.bind(setBuilder);
          setBuilder.where = (...whereArgs: unknown[]) => {
            const whereBuilder = origWhere(...whereArgs);
            const origRun = whereBuilder.run.bind(whereBuilder);
            whereBuilder.run = async () => {
              const hook = getHook();
              if (hook) await hook();
              preSend?.();
              return origRun();
            };
            return whereBuilder;
          };
          return setBuilder;
        };
        return builder;
      };
    },
  });
}

async function setupPresentationHarness(
  t: TestContext,
  opts: { providers: ProviderView[]; ownerId?: string },
) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pres-rename-'));
  const initialOwnerId = opts.ownerId ?? 'owner-a';
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: initialOwnerId });
  t.after(() => {
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  createCustomProvidersTable(sqlite);

  const baseClient = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  let nextUpdateHook: (() => Promise<void>) | null = null;
  const takeHook = () => {
    const hook = nextUpdateHook;
    nextUpdateHook = null;
    return hook;
  };
  const wrappedClient: DbClient = {
    ...baseClient,
    get drizzle() {
      return wrapDrizzleForPause(baseClient.drizzle, takeHook);
    },
    drizzleWithPreSend(preSend: () => void) {
      return wrapDrizzleForPause(baseClient.drizzle, takeHook, preSend);
    },
  };
  setCurrentDbClient(wrappedClient, 'isolated');
  t.after(() => clearCurrentDbClient(wrappedClient));

  let refreshCount = 0;
  let broadcastCount = 0;
  const bindings = makerModelSettingsIpcBindings({
    assertWritable: () => {},
    isProfileHeld: () => false,
    getSelectableCatalog: () => ({ version: 1, providers: opts.providers } as unknown as Catalog),
    listProviderViews: async () => opts.providers,
    listProviderIds: () => opts.providers.map((provider) => provider.id),
    withAvailabilityPolicyMutation: async (_providerId, run) => run(),
    setRemoteProviderInvocationEnabled: async () => {},
    refreshCustomProviders: async () => {
      refreshCount += 1;
    },
    refreshContextSettings: async () => {},
    hasCodexRuntime: () => true,
    broadcastProviderChanged: () => {
      broadcastCount += 1;
    },
    broadcastReferenceModelPricingChanged: () => {},
  });
  const handler = bindings['maker:provider:presentation:set'];
  assert.ok(handler);

  const invoke = async (input: Record<string, unknown>) => {
    const ctx: HostIpcHandlerContext = {
      caller: 'local',
      owner: getActiveDataOwnerPushStamp(),
      signal: new AbortController().signal,
    };
    return handler([input], ctx);
  };

  const pauseNextUpdate = () => {
    let onEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      onEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    nextUpdateHook = async () => {
      onEntered();
      await gate;
    };
    t.after(() => release());
    return { entered, release };
  };

  const readUpdatedAt = (id: string): number => {
    const row = sqlite.prepare('SELECT updated_at FROM custom_providers WHERE id = ?').get(id) as
      | { updated_at: number }
      | undefined;
    assert.ok(row, `expected row for ${id}`);
    return row.updated_at;
  };

  return {
    sqlite,
    invoke,
    pauseNextUpdate,
    readUpdatedAt,
    ownerStamp: () => getActiveDataOwnerPushStamp(),
    switchOwner: (ownerId: string) => configureHostOwner({ userDataDir: profileDir, ownerId }),
    getCounts: () => ({ refreshCount, broadcastCount }),
  };
}

test(
  'remote rename paused after last SELECT preserves concurrent local URL and model edits and advances updatedAt',
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const providerId = 'preset-conn';
    const providerView: ProviderView = {
      id: providerId,
      name: 'A',
      source: 'user',
      connected: true,
      models: {},
      auth: { method: 'api-key' },
    } as unknown as ProviderView;
    const h = await setupPresentationHarness(t, { providers: [providerView] });
    await createCustomProvider(
      {
        id: 'preset-conn',
        name: 'A',
        runtimes: {
          codex: {
            baseUrl: 'https://u1.example/v1',
            catalogPresetId: 'openrouter',
            models: [{ id: 'm1', name: 'M1' }],
          },
        },
      },
      1_000,
    );

    const stamp = h.ownerStamp();
    const gate = h.pauseNextUpdate();
    const renaming = h.invoke({
      providerId,
      action: 'rename',
      name: 'B',
      dataOwnerId: stamp.dataOwnerId,
      ownerGeneration: stamp.ownerGeneration,
    });
    await gate.entered;

    const localNow = Date.now() + 60_000;
    const localUpdated = await updateCustomProvider(
      'preset-conn',
      {
        id: 'preset-conn',
        name: 'A',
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
      localNow,
    );
    assert.ok(localUpdated);
    const localUpdatedAt = h.readUpdatedAt('preset-conn');

    gate.release();
    assert.equal(await renaming, undefined);

    const stored = await getCustomProvider('preset-conn');
    assert.ok(stored);
    assert.equal(stored.name, 'B');
    assert.equal(stored.runtimes.codex?.baseUrl, 'https://u2.example/v1');
    assert.equal(stored.runtimes.codex?.catalogPresetId, 'openrouter');
    assert.deepEqual(
      stored.runtimes.codex?.models.map((model) => ({ id: model.id, name: model.name })),
      [
        { id: 'm2', name: 'M2' },
        { id: 'm3', name: 'M3' },
      ],
    );
    assert.ok(h.readUpdatedAt('preset-conn') > localUpdatedAt);
    assert.deepEqual(h.getCounts(), { refreshCount: 1, broadcastCount: 1 });
  },
);

test(
  'appearance icon and name update fails, rolls back icon, and skips OAuth presentation copy when provider is deleted before final update',
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const providerId = 'oauth-conn';
    const providerView: ProviderView = {
      id: providerId,
      name: 'Old Name',
      source: 'user',
      connected: true,
      models: {},
      auth: { method: 'oauth' },
    } as unknown as ProviderView;
    const h = await setupPresentationHarness(t, { providers: [providerView] });
    await createCustomProvider({
      id: 'oauth-conn',
      name: 'Old Name',
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'client-1',
          scopes: '',
        },
      },
      runtimes: {
        codex: {
          baseUrl: 'https://u1.example/v1',
          models: [{ id: 'm1', name: 'M1' }],
        },
      },
    });
    await setProviderConnectionIcon(providerId, 'work');

    const stamp = h.ownerStamp();
    const gate = h.pauseNextUpdate();
    const updating = h.invoke({
      providerId,
      action: 'appearance',
      name: 'New Name',
      icon: 'mark-glm',
      dataOwnerId: stamp.dataOwnerId,
      ownerGeneration: stamp.ownerGeneration,
    });
    await gate.entered;
    assert.equal(readProviderConnectionIcons()[providerId], 'mark-glm');

    await deleteCustomProvider('oauth-conn');
    gate.release();

    await assert.rejects(
      updating,
      (error: unknown) =>
        typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'NOT_FOUND',
    );
    assert.equal(await getCustomProvider('oauth-conn'), null);
    assert.equal(readProviderConnectionIcons()[providerId], 'work');
    assert.equal(readProviderPresentation(providerId).name, undefined);
    assert.deepEqual(h.getCounts(), { refreshCount: 0, broadcastCount: 0 });
  },
);

test(
  'appearance update clears newly written icon when no prior icon existed and provider is deleted before final update',
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const providerId = 'oauth-no-icon';
    const providerView: ProviderView = {
      id: providerId,
      name: 'Old Name',
      source: 'user',
      connected: true,
      models: {},
      auth: { method: 'oauth' },
    } as unknown as ProviderView;
    const h = await setupPresentationHarness(t, { providers: [providerView] });
    await createCustomProvider({
      id: 'oauth-no-icon',
      name: 'Old Name',
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'client-1',
          scopes: '',
        },
      },
      runtimes: {
        codex: {
          baseUrl: 'https://u1.example/v1',
          models: [{ id: 'm1', name: 'M1' }],
        },
      },
    });

    const stamp = h.ownerStamp();
    const gate = h.pauseNextUpdate();
    const updating = h.invoke({
      providerId,
      action: 'appearance',
      name: 'New Name',
      icon: 'mark-glm',
      dataOwnerId: stamp.dataOwnerId,
      ownerGeneration: stamp.ownerGeneration,
    });
    await gate.entered;
    assert.equal(readProviderConnectionIcons()[providerId], 'mark-glm');

    await deleteCustomProvider('oauth-no-icon');
    gate.release();

    await assert.rejects(
      updating,
      (error: unknown) =>
        typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'NOT_FOUND',
    );
    assert.equal(await getCustomProvider('oauth-no-icon'), null);
    assert.equal(readProviderConnectionIcons()[providerId], undefined);
    assert.equal(readProviderPresentation(providerId).name, undefined);
    assert.deepEqual(h.getCounts(), { refreshCount: 0, broadcastCount: 0 });
  },
);

test(
  'stale rename across A -> B -> A account switch with changed ownerGeneration does not write name, roll back icon, or refresh new generation',
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const providerId = 'shared-conn';
    const providerView: ProviderView = {
      id: providerId,
      name: 'Gen1 Name',
      source: 'user',
      connected: true,
      models: {},
      auth: { method: 'oauth' },
    } as unknown as ProviderView;
    const h = await setupPresentationHarness(t, { providers: [providerView], ownerId: 'owner-a' });
    await createCustomProvider({
      id: 'shared-conn',
      name: 'Gen1 Name',
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'client-1',
          scopes: '',
        },
      },
      runtimes: {
        codex: {
          baseUrl: 'https://u1.example/v1',
          models: [{ id: 'm1', name: 'M1' }],
        },
      },
    });
    await setProviderConnectionIcon(providerId, 'work');

    const gen1Stamp = h.ownerStamp();
    const gen1Scope = activeOwnerScopeKey();
    const gate = h.pauseNextUpdate();
    const staleCall = h.invoke({
      providerId,
      action: 'appearance',
      name: 'Stale Gen1 Rename',
      icon: 'mark-glm',
      dataOwnerId: gen1Stamp.dataOwnerId,
      ownerGeneration: gen1Stamp.ownerGeneration,
    });
    await gate.entered;
    assert.equal(readProviderConnectionIcons()[providerId], 'mark-glm');

    h.switchOwner('owner-b');
    h.switchOwner('owner-a');
    const gen3Stamp = h.ownerStamp();
    assert.equal(gen3Stamp.dataOwnerId, gen1Stamp.dataOwnerId);
    assert.notEqual(activeOwnerScopeKey(), gen1Scope);
    assert.ok(gen3Stamp.ownerGeneration > gen1Stamp.ownerGeneration);

    const presentationStore = getHostProviderPresentationStore();
    let gen3RollbackWriteAttempts = 0;
    const origUpdateAtomic = presentationStore.updateAtomic;
    presentationStore.updateAtomic = ((...args: Parameters<typeof origUpdateAtomic>) => {
      gen3RollbackWriteAttempts += 1;
      return origUpdateAtomic(...args);
    }) as typeof origUpdateAtomic;
    t.after(() => {
      presentationStore.updateAtomic = origUpdateAtomic;
    });

    gate.release();

    await assert.rejects(
      staleCall,
      (error: unknown) =>
        typeof error === 'object'
        && error !== null
        && (error as { code?: unknown }).code === 'PRECONDITION_FAILED',
    );
    assert.equal((await getCustomProvider('shared-conn'))?.name, 'Gen1 Name');
    assert.equal(readProviderConnectionIcons()[providerId], 'mark-glm');
    assert.equal(gen3RollbackWriteAttempts, 0);
    assert.equal(readProviderPresentation(providerId).name, undefined);
    assert.deepEqual(h.getCounts(), { refreshCount: 0, broadcastCount: 0 });
  },
);
