import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { installedGhostStoragePart, installedGhostPhysicalRelId } from '../../../desktop/src/shared/pluginIdentity.js';
import { GhostOauthAccountManager } from '../../../desktop/src/main/cindy-brain/ghostOauthAccounts.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostGhostsIpcService } from './ghosts-ipc-service.js';
import { createHostPluginRuntime } from './runtime.js';

const channel = 'ghosts:reusable-accounts';
const host = 'api.example.test';
const inject = { header: 'Authorization', format: 'Bearer {value}' };
const oauth = { authorizeUrl: 'https://' + host + '/auth', tokenUrl: 'https://' + host + '/token',
  scopes: ['read'], clientId: 'fixture', redirectPort: 43117 };

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(root, name);
    return [name, fs.statSync(file).isDirectory() ? null : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

test('account reuse list reads approved installations without changes and revalidates before delivery', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-reuse-read-'));
  const options = { userDataDir: root, ownerId: 'test-owner' };
  configureHostOwner(options);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const desktop = createHostGhostManager(options);
  const manager = createHostGhostManager(options);
  t.after(() => { desktop.disposeNotificationIndex(); manager.disposeNotificationIndex(); fs.rmSync(root, { recursive: true, force: true }); });
  async function install(id: string, source: boolean) {
    const file = await writeTestCindyPackage(path.join(root, id + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js',
      settingsHtml: 'settings.html', tools: [{ name: 'echo', description: 'fixture', parameters: { type: 'object' } }],
      node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' },
      network: { hosts: [host], secrets: [{ key: 'login', label: 'Login', source: 'oauth', oauth, inject },
        { key: 'pat', label: 'PAT', inject }],
        ...(source && { connections: [{ key: 'server', label: 'Server', hint: 'Server', inject }] }) },
    }, { 'main.js': 'export {};', 'settings.html': '<p>Settings</p>',
      'worker.cjs': `const readline = require('node:readline');
        readline.createInterface({input: process.stdin}).on('line', line => {
          const req = JSON.parse(line);
          if (req.method === 'echo') console.log(JSON.stringify({jsonrpc:'2.0', id:req.id, result:req.params}));
        });` });
    const result = await desktop.install(file, { namespace: null });
    assert.ok('ghost' in result, JSON.stringify(result));
    return result.ghost;
  }
  const target = await install('reuse-target', false);
  const source = await install('reuse-source', true);
  const id = installedGhostStoragePart(target), from = installedGhostStoragePart(source);
  const vaultDir = path.join(root, 'test-vault');
  fs.mkdirSync(vaultDir);
  const effects = { writes: 0, deletes: 0, notifications: 0, network: 0, refresh: 0, recovery: 0 };
  const secretFile = (key: string) => path.join(vaultDir, Buffer.from(key).toString('base64url'));
  const runtime = await createHostPluginRuntime({
    manager, profileDir: root, ownerId: options.ownerId, getLoginEmail: () => null, getSession: () => undefined,

    credentials: {
      read(key) { try { return fs.readFileSync(secretFile(key), 'utf8'); } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      } },
      write(key, value) { effects.writes++; fs.writeFileSync(secretFile(key), value); },
      remove(key) { effects.deletes++; fs.rmSync(secretFile(key), { force: true }); },
    },
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'session_closed' }),
    invalidateFileConfirmations: () => {},
    publish: () => { effects.notifications++; },
  });
  try {
    const store = runtime.secret.storeGhostSecret;
    store(from, 'login-accounts', JSON.stringify({ accounts: [{ id: 'one', label: 'Account', status: 'connected' }] }));
    store(id, 'login-accounts', JSON.stringify({ accounts: [{ id: 'linked', label: 'Linked',
      reused: { instanceKey: from, secretKey: 'login', accountId: 'one' } }] }));
    store(from, 'server-connections', JSON.stringify({ connections: [{ id: 'connection', host, label: 'Server' }] }));
    store(from, 'server-token-connection', 'private-fixture-token');
    store(from, 'pat', 'private-saved-secret');
    for (const name of fs.readdirSync(vaultDir)) {
      if (Buffer.from(name, 'base64url').toString().includes('hint')) fs.unlinkSync(path.join(vaultDir, name));
    }
    t.mock.method(globalThis, 'fetch', () => { effects.network++; throw Error('unexpected network'); });
    const repairingList = t.mock.method(manager, 'list', () => { effects.recovery++; throw Error('repairing roster'); });
    t.mock.method(GhostOauthAccountManager.prototype, 'getFreshAccessToken', () => { effects.refresh++; throw Error('refresh'); });
    effects.writes = effects.deletes = effects.notifications = 0;
    const service = createHostGhostsIpcService({ getPlugins: () => runtime, getOwnerId: () => options.ownerId,
      getMaker: () => assert.fail('background task runtime'),
      assertWritable: () => assert.fail('write gate'), isOwnerCurrent: () => runtime.current(), isOwnerBoundaryPending: () => false,
      publishPush: () => { effects.notifications++; }, validateTaskConfig: async () => assert.fail('task config'),
      getProvisionIdentity: () => null, getAuxiliaryModelLabel: () => null, getBuiltinGhostsDir: () => path.join(root, 'builtin') });
    const entry = findHostIpcEntry(channel)!;
    const route = createHostIpcRoute({ instanceId: 'test', entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp,
      bindings: { [channel]: ghostsIpcBindings(testAssemblyContext({ getGhostsIpcService: () => service }))[channel] } });
    const read = () => route.handle({ channel, caller: 'local-api:test', trustedNativeClient: true,
      headers: { 'x-cindy-host-instance': 'test', 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
      body: { args: [id], owner: getActiveDataOwnerPushStamp() } });
    const before = snapshot(root);
    const reply = await read();
    const ref = { instanceKey: from, pluginName: 'reuse-source' };
    const linked = { id: 'linked', label: 'Linked', status: 'connected' };
    assert.deepEqual(reply.body, { ok: true, result: [
      { key: 'login', label: 'Login', options: [{ ...ref, secretKey: 'login', accountId: 'one', label: 'Account', scopes: ['read'] }], accounts: [linked] },
      { key: 'pat', label: 'PAT', options: [
        { ...ref, kind: 'secret', secretKey: 'pat', accountId: 'saved', label: 'PAT', scopes: [] },
        { ...ref, kind: 'connection', secretKey: 'server', accountId: 'connection', label: 'Server', scopes: [] },
      ], accounts: [] },
    ] });
    assert.deepEqual(snapshot(root), before);
    repairingList.mock.restore();
    const call = await runtime.node.handleRequest(id, { type: 'node-request', method: 'echo', params: { value: 'original install' } });
    assert.deepEqual(call, { ok: true, result: { value: 'original install' } });
    const finalize = await reply.prepareReply!();
    const receipt = path.join(desktop.approvalStateRoot(), installedGhostPhysicalRelId(source) + '.json');
    const original = fs.readFileSync(receipt);
    fs.unlinkSync(receipt);
    assert.equal(finalize().status, 409);
    const expired = { ok: true, result: [{ key: 'login', label: 'Login', options: [], accounts: [{ ...linked, status: 'expired' }] },
      { key: 'pat', label: 'PAT', options: [], accounts: [] }] };
    assert.deepEqual((await read()).body, expired);
    const roster = runtime.readOnlyRoster();
    const views = runtime.authorization.reuseViews({ ...roster, lookup(key) {
      const item = roster.lookup(key);
      return key === from && item ? { ...item, enabled: true } : item;
    } }, [id, from]);
    assert.deepEqual(views.saved.list(id, 'pat').options, []);
    fs.writeFileSync(receipt, original);
    assert.deepEqual(await desktop.setEnabled(installedGhostPhysicalRelId(target), false), { ok: true });
    const disabled = await read();
    assert.deepEqual(disabled.body, expired);
    const previousOwner = await disabled.prepareReply!();
    configureHostOwner({ userDataDir: root, ownerId: 'next-owner' });
    assert.equal(previousOwner().status, 409);
    assert.deepEqual(effects, { writes: 0, deletes: 0, notifications: 0, network: 0, refresh: 0, recovery: 0 });
  } finally { await runtime.close(); }
});
