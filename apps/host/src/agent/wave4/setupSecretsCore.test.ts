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
import { customMcpSecretStorageKey, providerSecretStorageKey } from '../../../../desktop/src/shared/providerSecrets.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostProviderConfig } from '../provider-config.js';
import { createCredentialStore, createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createHostPluginSecrets } from '../../plugins/secrets.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createSetupSecretWriter, type SetupSecretPorts } from './setupSecretsCore.js';

const owner = 'fixture-owner';
const prefix = 'owner_' + dataOwnerStorageKey(owner) + '_';
const mcp: CustomMcpConfig = { id: 'notes', name: 'Notes', transport: 'http', url: 'https://mcp.invalid/notes', headers: {} } as CustomMcpConfig;

function ghost(id: string, namespace: string | null | undefined): InstalledGhost {
  return {
    enabled: true, dir: '/nonexistent/' + (namespace ?? 'root') + '-' + id, namespace, approval: { state: 'approved', revision: '1' },
    manifest: { schemaVersion: 3, id, name: id, version: '1.0.0', kind: 'chip', entry: 'main.js', slots: ['network', 'node'],
      network: { hosts: ['api.invalid'], secrets: [
        { key: 'token', label: 'Token', inject: { header: 'Authorization', format: 'Bearer {value}' } },
        { key: 'login', label: 'Login', source: 'user', oauth: { authorizeUrl: 'https://auth.invalid', tokenUrl: 'https://auth.invalid/token' } },
      ] },
      node: { secretBindings: [{ key: 'region', env: 'REGION' }] } },
  } as unknown as InstalledGhost;
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-secrets-')));
  cleanup.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  const client = {} as DbClient;
  setCurrentDbClient(client, owner);
  cleanup.after(() => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const key = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16, 5)) });
  const state = { current: true, failEncrypt: false, commits: 0, retireAtCommit: 0, refreshError: null as Error | null };
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt(value: string) {
      if (state.failEncrypt) throw new Error('encryption unavailable');
      return key.encrypt(value);
    },
    decrypt: key.decrypt,
  } });
  const config = createHostProviderConfig({ profileDir: profile, ownerId: owner, credentials,
    openExternal: async () => assert.fail('credential write opened a browser') });
  cleanup.after(() => config.close());
  let commit: (() => void) | undefined;
  const pluginSecrets = createHostPluginSecrets(profile, owner, {
    read: item => credentials.read(item),
    write: (item, value) => credentials.write(item, value, commit),
    remove: item => credentials.remove(item),
  });
  const roster = [ghost('weather', null), ghost('maps', 'team-a'), ghost('maps', 'team-b')];
  const providers = new Map<string, { config: Record<string, unknown>; keys: Record<string, string> }>();
  const servers = new Map<string, CustomMcpConfig>();
  const changes: string[] = [];
  const ports: SetupSecretPorts = {
    provider: {
      async create(item, keys, admit) {
        const id = item.id as string;
        if (providers.has(id)) throwIpcError('ALREADY_EXISTS', 'Provider already exists');
        if (item.confirm) return { ok: false };
        admit();
        providers.set(id, { config: item, keys });
        return { ok: true };
      },
    },
    mcp: {
      async create(item, admit) {
        if (servers.has(item.id)) throwIpcError('ALREADY_EXISTS', 'MCP already exists');
        admit();
        servers.set(item.id, item);
      },
      storeToken: (id, token, admit) => credentials.write(prefix + customMcpSecretStorageKey(id), token, admit),
      async refresh() { if (state.refreshError) throw state.refreshError; },
    },
    builtin: {
      has: id => config.hasBuiltinApiKey(id),
      store(id, value, admit) {
        const writer = config.builtinApiKeyWriter(owner);
        writer.assertCurrent();
        writer.store(id, value, admit);
      },
    },
    plugins: {
      roster: () => roster,
      saved: (instance, item) => pluginSecrets.ghostSecretSaved(instance, item),
      store(instance, item, value, admit) {
        commit = admit;
        try { return pluginSecrets.storeGhostSecret(instance, item, value); } finally { commit = undefined; }
      },
      changed: (instance, item) => { changes.push(instance + ':' + item); },
    },
  };
  const check = () => {
    state.commits++;
    if (state.retireAtCommit && state.commits >= state.retireAtCommit) state.current = false;
    if (!state.current) throwIpcError('PRECONDITION_FAILED', 'Setup execution retired');
  };
  const writer = createSetupSecretWriter(ports, check);
  const stored = () => fs.existsSync(path.join(profile, 'safe-storage')) ? fs.readdirSync(path.join(profile, 'safe-storage')).sort() : [];
  const armRetire = (after: number) => { state.commits = 0; state.retireAtCommit = after; };
  return { profile, state, writer, credentials, config, pluginSecrets, providers, servers, changes, stored, armRetire };
}

test('builtin provider keys go to the Host owner credential store and existing keys are reported', async t => {
  const f = await fixture(t);
  assert.equal(f.writer.hasBuiltinKey('gemini'), false);
  assert.equal(f.writer.storeBuiltinKey('gemini', 'synthetic-gemini-key'), true);
  assert.equal(f.writer.hasBuiltinKey('gemini'), true);
  assert.equal(f.credentials.read(prefix + providerSecretStorageKey('gemini')), 'synthetic-gemini-key');
  assert.deepEqual(f.stored(), [prefix + providerSecretStorageKey('gemini') + '.enc']);
});

test('unknown builtin key ids are refused without touching the credential store', async t => {
  const f = await fixture(t);
  assert.equal(f.writer.hasBuiltinKey('not-a-provider'), false);
  assert.equal(f.writer.storeBuiltinKey('not-a-provider', 'synthetic'), false);
  assert.deepEqual(f.stored(), []);
});

test('builtin key write stops at the commit point when the execution retires mid-write', async t => {
  const f = await fixture(t);
  f.armRetire(3);
  assert.throws(() => f.writer.storeBuiltinKey('gemini', 'synthetic-gemini-key'), /retired/);
  assert.deepEqual(f.stored(), []);
  f.state.current = true;
  f.state.retireAtCommit = 0;
  assert.equal(f.writer.hasBuiltinKey('gemini'), false);
});

test('builtin key storage failure is reported as not written', async t => {
  const f = await fixture(t);
  f.state.failEncrypt = true;
  assert.equal(f.writer.storeBuiltinKey('gemini', 'synthetic-gemini-key'), false);
  assert.deepEqual(f.stored(), []);
});

test('plugin secrets keep declared user keys only and never overwrite a saved target value', async t => {
  const f = await fixture(t);
  const weather = f.writer.pluginInstanceKey('weather', null)!;
  assert.ok(weather);
  assert.ok(f.pluginSecrets.storeGhostSecret(weather, 'region', 'target-region'));
  const written = f.writer.storePluginSecrets(weather, {
    token: 'source-token', region: 'source-region', login: 'source-oauth', extra: 'source-extra',
  });
  assert.equal(written, 1);
  assert.deepEqual(f.changes, [weather + ':token']);
  assert.equal(f.pluginSecrets.readGhostSecretStrict(weather, 'token'), 'source-token');
  assert.equal(f.pluginSecrets.readGhostSecretStrict(weather, 'region'), 'target-region');
  assert.equal(f.pluginSecrets.ghostSecretSaved(weather, 'login'), false);
  assert.equal(f.pluginSecrets.ghostSecretSaved(weather, 'extra'), false);
});

test('plugin instance lookup follows the source namespace and unknown plugins write nothing', async t => {
  const f = await fixture(t);
  const a = f.writer.pluginInstanceKey('maps', 'team-a');
  const b = f.writer.pluginInstanceKey('maps', 'team-b');
  assert.ok(a && b && a !== b);
  assert.equal(f.writer.pluginInstanceKey('maps', null), null);
  assert.equal(f.writer.pluginInstanceKey('missing', null), null);
  assert.equal(f.writer.storePluginSecrets('missing', { token: 'source-token' }), 0);
  assert.deepEqual(f.stored(), []);
});

test('plugin secret migration stops before the next value once the execution retires', async t => {
  const f = await fixture(t);
  const weather = f.writer.pluginInstanceKey('weather', null)!;
  f.armRetire(5);
  assert.throws(() => f.writer.storePluginSecrets(weather, { token: 'source-token', region: 'source-region' }), /retired/);
  f.state.current = true;
  f.state.retireAtCommit = 0;
  assert.equal(f.pluginSecrets.ghostSecretSaved(weather, 'token'), true);
  assert.equal(f.pluginSecrets.ghostSecretSaved(weather, 'region'), false);
  assert.deepEqual(f.changes, [weather + ':token']);
});

test('custom MCP config and token are saved for the Host owner and refresh failures are reported', async t => {
  const f = await fixture(t);
  f.state.refreshError = Object.assign(new Error('[HOST_NOT_READY] refresh'), { code: 'HOST_NOT_READY' });
  const receipt = await f.writer.createMcpServer(mcp, 'synthetic-mcp-token');
  assert.equal(receipt.configurationSaved, true);
  assert.equal(receipt.token, 'saved');
  assert.equal(typeof receipt.refreshError, 'string');
  assert.deepEqual(f.servers.get('notes'), mcp);
  assert.equal(f.credentials.read(prefix + customMcpSecretStorageKey('notes')), 'synthetic-mcp-token');
  f.state.refreshError = null;
  await assert.rejects(f.writer.createMcpServer(mcp, 'other-token'), /ALREADY_EXISTS/);
  assert.equal(f.credentials.read(prefix + customMcpSecretStorageKey('notes')), 'synthetic-mcp-token');
  assert.deepEqual(await f.writer.createMcpServer({ ...mcp, id: 'plain' } as CustomMcpConfig, null),
    { configurationSaved: true, token: 'not-requested', refreshError: null });
});

test('MCP token storage failure keeps the saved connection and reports the token as failed', async t => {
  const f = await fixture(t);
  f.state.failEncrypt = true;
  const receipt = await f.writer.createMcpServer(mcp, 'synthetic-mcp-token');
  assert.deepEqual(receipt, { configurationSaved: true, token: 'failed', refreshError: null });
  assert.ok(f.servers.has('notes'));
  assert.deepEqual(f.stored(), []);
});

test('execution retiring between MCP config and token stops instead of reporting a token failure', async t => {
  const f = await fixture(t);
  f.armRetire(3);
  await assert.rejects(f.writer.createMcpServer(mcp, 'synthetic-mcp-token'), /retired/);
  assert.ok(f.servers.has('notes'));
  assert.deepEqual(f.stored(), []);
});

test('custom providers are created through the admitted provider writer; confirmations are skipped', async t => {
  const f = await fixture(t);
  assert.equal(await f.writer.createProvider({ id: 'relay' }, { claude: 'synthetic-relay-key' }), 'done');
  assert.deepEqual(f.providers.get('relay')?.keys, { claude: 'synthetic-relay-key' });
  assert.equal(await f.writer.createProvider({ id: 'codex-relay', confirm: true }, {}), 'skipped');
  assert.equal(f.providers.has('codex-relay'), false);
  f.state.current = false;
  await assert.rejects(f.writer.createProvider({ id: 'late' }, {}), /retired/);
  assert.equal(f.providers.has('late'), false);
});
