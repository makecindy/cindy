import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { CustomMcpConfig } from '../../../../desktop/src/shared/customMcp.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../../desktop/src/shared/localModelRuntime.js';
import { customMcpSecretStorageKey } from '../../../../desktop/src/shared/providerSecrets.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostProviderConfig } from '../provider-config.js';
import type { HostProviderAdmin } from '../provider-admin.js';
import { createCredentialStore, createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createHostPluginSecrets } from '../../plugins/secrets.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createSetupSecretWriter } from './setupSecretsCore.js';
import { hostSetupSecretPorts } from './setupTransferSecretsCore.js';

const owner = 'fixture-owner';
const prefix = 'owner_' + dataOwnerStorageKey(owner) + '_';
const mcp = { id: 'notes', name: 'Notes', transport: 'http', url: 'https://mcp.invalid/notes', headers: {} } as CustomMcpConfig;
const relay = { id: 'relay', name: 'Relay', runtimes: { 'claude-code': { baseUrl: 'https://relay.invalid/anthropic', models: [{ id: 'm1', name: 'M1' }] } } };
const weather = {
  enabled: true, dir: '/nonexistent/weather', namespace: null, approval: { state: 'approved', revision: '1' },
  manifest: { schemaVersion: 3, id: 'weather', name: 'weather', version: '1.0.0', kind: 'chip', entry: 'main.js', slots: ['network'],
    network: { hosts: ['api.invalid'], secrets: [{ key: 'token', label: 'Token', inject: { header: 'Authorization', format: 'Bearer {value}' } }] } },
} as unknown as InstalledGhost;

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-transfer-secrets-')));
  cleanup.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  const client = {} as DbClient;
  setCurrentDbClient(client, owner);
  cleanup.after(() => { clearCurrentDbClient(client); configureHostOwner({ userDataDir: profile, ownerId: null }); });
  const key = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16, 7)) });
  const credentials = await createCredentialStore({ userDataDir: profile, codec: { encrypt: key.encrypt, decrypt: key.decrypt } });
  const config = createHostProviderConfig({ profileDir: profile, ownerId: owner, credentials,
    openExternal: async () => assert.fail('credential write opened a browser') });
  cleanup.after(() => config.close());
  let commit: (() => void) | undefined;
  const pluginSecrets = createHostPluginSecrets(profile, owner, {
    read: item => credentials.read(item),
    write: (item, value) => credentials.write(item, value, commit),
    remove: item => credentials.remove(item),
  });
  const state = { current: true, grants: [] as string[], events: [] as string[], created: [] as string[], admitted: 0,
    beforeInsert: undefined as undefined | (() => Promise<void>) };
  const admin: HostProviderAdmin = {
    async run(admission, work) {
      admission.admitWrite();
      return work({
        async createCustomProvider(item: { id: string }, _keys: unknown, _options: unknown, recheck?: () => Promise<void>) {
          await recheck?.();
          state.created.push(item.id);
          return { ok: true };
        },
      } as never);
    },
    sweep: async () => {},
  };
  const servers = new Map<string, CustomMcpConfig>();
  const check = () => {
    state.admitted++;
    if (!state.current) throwIpcError('PRECONDITION_FAILED', 'Setup execution retired');
  };
  const ports = hostSetupSecretPorts({
    ownerId: () => owner,
    provider: () => ({ config, admin }),
    listProviders: async () => state.created.map(id => ({ id })),
    providerChanged: () => { state.events.push('provider'); },
    customMcp: () => ({
      getBuiltinMcpServerNames: () => [],
      listCustomMcpServers: async () => [...servers.values()],
      customMcpServerExists: async id => servers.has(id),
      async createCustomMcpServer(item, admit) {
        await state.beforeInsert?.();
        admit();
        servers.set(item.id, item);
      },
      async refreshCustomMcpProviders() { state.events.push('refresh'); },
    }),
    async mcpChanged() { state.events.push('mcp'); },
    credential(item, admit) {
      state.grants.push(item);
      return { write: value => credentials.write(item, value, admit) };
    },
    plugins: () => ({
      roster: () => [weather],
      saved: (instance, item) => pluginSecrets.ghostSecretSaved(instance, item),
      store(instance, item, value) {
        commit = check;
        try { return pluginSecrets.storeGhostSecret(instance, item, value); } finally { commit = undefined; }
      },
      changed: (instance, item) => { state.events.push('plugin:' + instance + ':' + item); },
    }),
  }, () => { if (!state.current) throwIpcError('PRECONDITION_FAILED', 'Setup execution retired'); });
  return { state, writer: createSetupSecretWriter(ports, check), ports, credentials, config, servers };
}

test('a migrated MCP token lands under the owner-scoped key the Host gateway reads, then MCP consumers refresh', async t => {
  const f = await fixture(t);
  const receipt = await f.writer.createMcpServer(mcp, 'synthetic-mcp-token');
  assert.deepEqual(receipt, { configurationSaved: true, token: 'saved', refreshError: null });
  assert.deepEqual(f.state.grants, [prefix + customMcpSecretStorageKey('notes')]);
  assert.equal(f.credentials.read(prefix + customMcpSecretStorageKey('notes')), 'synthetic-mcp-token');
  assert.deepEqual(f.state.events, ['refresh', 'mcp']);
  assert.deepEqual([...await f.ports.mcpIds()], ['notes']);
});

test('an MCP server is not inserted when the setup writer retires while the Host store is still preparing the row', async t => {
  const f = await fixture(t);
  f.state.beforeInsert = async () => { f.state.current = false; };
  await assert.rejects(f.writer.createMcpServer(mcp, 'synthetic-mcp-token'), /retired/);
  assert.equal(f.servers.size, 0);
  assert.deepEqual(f.state.grants, []);
});

test('a provider the Host does not serve is refused before the provider admin runs', async t => {
  const f = await fixture(t);
  await assert.rejects(f.writer.createProvider({ ...relay, id: MANAGED_OLLAMA_PROVIDER_ID }, {}), /not changed on the Host/);
  assert.deepEqual(f.state.created, []);
  assert.equal(await f.writer.createProvider(relay, { 'claude-code': 'synthetic-relay-key' }), 'done');
  assert.deepEqual(f.state.created, ['relay']);
  assert.deepEqual([...await f.ports.providerIds()], ['relay']);
});

test('every builtin key Desktop migrates is written through the Host owner key writer, not only the settings-page pair', async t => {
  const f = await fixture(t);
  assert.equal(f.writer.storeBuiltinKey('brave', 'synthetic-brave-key'), true);
  assert.equal(f.config.hasBuiltinApiKey('brave'), true);
  assert.equal(f.writer.hasBuiltinKey('brave'), true);
  assert.deepEqual(f.state.events, ['provider']);
  f.state.current = false;
  assert.throws(() => f.writer.storeBuiltinKey('tavily', 'late-key'), /retired/);
  f.state.current = true;
  assert.equal(f.config.hasBuiltinApiKey('tavily'), false);
});

test('plugin secrets stop at the commit point once the setup writer retires', async t => {
  const f = await fixture(t);
  assert.equal(f.writer.storePluginSecrets('weather', { token: 'synthetic-weather-token' }), 1);
  assert.deepEqual(f.state.events, ['plugin:weather:token']);
  f.state.current = false;
  assert.throws(() => f.writer.storePluginSecrets('weather', { token: 'late-token' }), /retired/);
  assert.deepEqual(f.state.events, ['plugin:weather:token']);
});
