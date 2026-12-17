import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createGhostKvStore } from '../../../../desktop/src/main/cindy-brain/ghostKvStore.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { createHostPluginAuthorization } from '../../plugins/authorization.js';
import { createHostPluginIdentity } from '../../plugins/identity.js';
import { createHostPluginSecrets } from '../../plugins/secrets.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createPluginCredentialRuntime } from './pluginCredentialRuntime.js';

const connect = { kind: 'connect', secretKey: 'token',
  source: { kind: 'secret', instanceKey: 'source', secretKey: 'token', accountId: 'saved' } };

async function setup(t: TestContext) {
  const profile = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reuse-owner-')));
  const owner = 'A';
  const root = (...items: string[]) => path.join(profile, ...items);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner });
  const items = ['source', 'target'].map(id => ({
    enabled: true, instanceKey: id, dir: root(id), namespace: null, approval: { state: 'approved', revision: '1' },
    manifest: { schemaVersion: 3, id, name: id, version: '1.0.0', kind: 'chip', entry: 'main.js', slots: ['network'],
      network: { hosts: ['api.example.invalid'],
        secrets: [{ key: 'token', label: 'Test', inject: { header: 'Authorization', format: 'Bearer {value}' } }] } },
  } as InstalledGhost));
  const findGhost = (id: string) => items.find(g => g.instanceKey === id) ?? null;
  const state = { active: true, held: false, generation: 1, changes: 0, writes: 0, afterWrite() {} };
  const data = new Map<string, string>();
  const secret = createHostPluginSecrets(profile, owner, {
    read: key => data.get(key) ?? null,
    write(key, value) { data.set(key, value); state.writes++; state.afterWrite(); },
    remove(key) { data.delete(key); },
  });
  assert.ok(secret.storeGhostSecret('source', 'token', randomUUID()));
  state.writes = 0;
  const assertCurrent = () => assert.ok(state.active);
  const identity = createHostPluginIdentity({ root, manager, findGhost, getUser: () => null, assertCurrent });
  const retired = new AbortController();
  const refuse = (): never => assert.fail('unexpected external service');
  const authorization = createHostPluginAuthorization({
    owner, root, getGhost: findGhost, list: () => items, current: () => state.active, assertCurrent,
    identity, secret, kv: createGhostKvStore({ getRootDir: () => root('kv') }),
    account: { hasLogin: () => false, post: refuse, endpoint: refuse, openExternal: refuse },
    signal: retired.signal, publish() { state.changes++; }, isProfileHeld: () => state.held,
  });
  t.after(async () => {
    retired.abort();
    await authorization.close();
    manager.disposeNotificationIndex();
    await fs.promises.rm(profile, { recursive: true, force: true });
  });
  const lease = { profile, assertCurrent() { assertCurrent(); assert.ok(!state.held); }, assertDeliveryCurrent: assertCurrent };
  const plugin = { ownerId: owner, profileDir: profile, assertCurrent, assertPluginAvailable: lease.assertCurrent, authorization };
  const page = new AbortController();
  const view = { document: {}, signal: page.signal, assertCurrent };
  const stamp = { dataOwnerId: owner, ownerGeneration: 1 };
  const reuse = createPluginCredentialRuntime({
    runtime: () => plugin,
    window: { profileDir: profile, profileHoldGeneration: () => state.generation, owner: () => stamp,
      localWindow: () => view, admission: () => lease, assertWritable: lease.assertCurrent },
  });
  const checks: Array<() => boolean> = [];
  const run = (payload: unknown = connect) => reuse({ caller: 'local', owner: stamp, signal: retired.signal,
    callerDocument: 'settings', nativeHostInstance: 'test', assertCallerAuthorized: assertCurrent,
    registerReplyCheck: check => checks.push(check) }, 'target', payload);
  return { run, page, state, checks, authorization, items };
}

test('the original manager stores and disconnects a reference under the target mutation lock', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.run(), { ok: true });
  assert.ok(f.authorization.resolveSavedCredential('target', 'token'));
  assert.equal(f.state.changes, 1);
  assert.deepEqual(await f.run({ kind: 'disconnect', secretKey: 'token', accountId: 'saved' }), { ok: true });
  assert.equal(f.authorization.resolveSavedCredential('target', 'token'), null);
});

for (const reason of ['hold', 'source', 'document']) {
  test('queued reuse rejects changed ' + reason + ' before any credential write', async t => {
    const f = await setup(t);
    const entered = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
    const task = f.authorization.withMutationLock('target', () => { entered.resolve(); return done.promise; });
    await entered.promise;
    const request = f.run().catch(() => ({ ok: false }));
    if (reason === 'hold') f.state.generation++;
    if (reason === 'source') f.items[0]!.enabled = false;
    if (reason === 'document') f.page.abort();
    done.resolve();
    await task;
    assert.equal((await request).ok, false);
    assert.equal(f.state.writes, 0);
    assert.equal(f.state.changes, 0);
  });
}

test('hold after publishing a credential reference preserves only the original reply', async t => {
  const f = await setup(t);
  f.state.afterWrite = () => {
    if (f.state.writes === 4) { f.state.held = true; f.state.generation++; }
  };
  assert.deepEqual(await f.run(), { ok: true });
  assert.equal(f.state.writes, 4);
  assert.ok(f.checks.every(check => check()));
  f.state.active = false;
  assert.ok(!f.checks.every(check => check()));
});
