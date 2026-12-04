import { test, vi } from 'vitest';
// Transport loading is outside pure projection; fail if this cloud-only guard is used.
vi.mock('../../../src/main/maker-host/pi-provider-transport.js', () => ({
  hostCredentialEndpointAllowed: () => {
    throw Error('Cloud credential path forbidden');
  },
}));
import assert from 'node:assert/strict';
import { validateCustomProviderConfig } from '../../../src/main/maker-host/custom-provider-store.js';
import { buildPiNativeProvidersFromConfigs } from '../../../src/main/maker-host/pi-native-catalog.js';
import { createLocalProductProvider } from './engine-workload-local.mjs';

// Real production validation + native route projection. Catalog IPC is an explicit
// fixture; this does not start Electron or claim candidate evidence.
test('generated anonymous route passes production validation and Pi direct native projection', async () => {
  const providers = [];
  let validated = false;
  const prior = globalThis.window;
  globalThis.window = {
    electronAPI: {
      authInitialize: async () => ({
        mode: 'local',
        isAuthenticated: false,
        canEnterApp: true,
        dataOwnerId: 'local-v1',
        ownerGeneration: 1,
      }),
      maker: {
        listProviders: async () => ({ providers, dataOwnerId: 'local-v1', ownerGeneration: 1 }),
        createCustomProvider: async (config) => {
          assert.deepEqual(validateCustomProviderConfig(config), { ok: true });
          const skipped = [];
          const native = buildPiNativeProvidersFromConfigs(
            [config],
            () => {
              throw Error('No credentials may be read');
            },
            (_, reason) => skipped.push(reason),
          );
          assert.deepEqual(skipped, []);
          assert.equal(native.providers.length, 1);
          assert.equal(native.providers[0].baseUrl, config.runtimes.pi.baseUrl);
          assert.equal(native.providers[0].api, 'openai-completions');
          assert.equal(native.providers[0].models[0].id, config.runtimes.pi.models[0].id);
          assert.equal(native.providers[0].apiKeyEnvVar, undefined);
          assert.deepEqual(native.env, {});
          validated = true;
          providers.push({
            id: config.id,
            name: config.name,
            connected: true,
            routing: { pi: { upstream: config.runtimes.pi.baseUrl, authStrategy: 'none' } },
            models: { pi: config.runtimes.pi.models },
          });
          return { ok: true };
        },
        deleteCustomProvider: async () => {
          providers.splice(0);
          return { ok: true };
        },
      },
    },
  };
  let owner;
  try {
    owner = await createLocalProductProvider({
      page: { evaluate: (fn, arg) => fn(arg) },
      ownerId: 'production-projection-fixture',
      runId: 'fixture',
    });
    assert.equal(validated, true);
    assert.equal((await owner.close()).confirmed, true);
  } finally {
    await owner?.close();
    globalThis.window = prior;
  }
});
