import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession, isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { createOverrideSettingsFile } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { createHostClient } from '../../../../desktop/src/main/host-delegation.js';
import { createLocalModeRequest, type LocalAction } from '../../../../desktop/src/main/host-window-adapters/m8LocalModeRequest.js';
import { AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { createOwnerBoundaryStop, runOwnerBoundary } from '../owner-boundary.ts';
import { commitLoginSessionAndOwner, withHostOwnerCommit } from '../skill-projection-owner.ts';
import { projectHostAuthState } from '../../auth-state.ts';
import { serializeHostSession } from '../../auth/device-identity.mjs';
import { hostAccountVaultLock } from '../../auth/refresh.mjs';
import { readHostStartupMode } from '../../auth/local-mode.ts';
import { createHostServer } from '../../server.mjs';
import { createLocalModeCutover } from './localModeCutover.ts';

test('native local mode handoff across the admission ledger, owner drain and authenticated login', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-cutover-')));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  const cloud = 'fixture-A';
  const local = 'local-v1';
  const instanceId = randomUUID();
  const token = randomUUID();
  const session = new Map<string, string>();
  const store = {
    read: (key: string) => session.get(key) ?? null,
    write: (key: string, value: string) => { session.set(key, value); },
    remove: (key: string) => { session.delete(key); },
  };
  let authorized = true;
  let hold = 0;
  let live = true;
  let epoch = 0;
  let db: DatabaseSync | null = null;
  const boundary = createOwnerBoundaryStop({ beginStop() { db?.close(); db = null; } });
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(root) { assert.equal(root, profile); assert.equal(db, null); },
    async fenceDatabases(root) {
      for (const name of fs.readdirSync(root).filter(name => name.endsWith('.db'))) {
        const file = new DatabaseSync(path.join(root, name));
        try { file.exec('BEGIN EXCLUSIVE; ROLLBACK'); } finally { file.close(); }
      }
    },
    assertWritable() { if (!authorized) throw createIpcError('PRECONDITION_FAILED', 'Lease revoked'); },
  }, true);
  const lease = occupancy.admission!;
  const servers: ReturnType<typeof createHostServer>[] = [];
  const providers = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  t.after(async () => {
    unblock.resolve();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    db?.close();
    occupancy.release();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const owner of [cloud, local]) {
    const file = new DatabaseSync(ownerDatabasePath(profile, owner));
    try {
      file.exec('CREATE TABLE history(owner TEXT)');
      file.prepare('INSERT INTO history VALUES(?)').run(owner);
    } finally { file.close(); }
  }
  function open(owner: string | null, directory: string) {
    assert.equal(db, null);
    if (owner) {
      db = new DatabaseSync(ownerDatabasePath(directory, owner));
      assert.equal(db.prepare('SELECT owner FROM history').get()?.owner, owner);
    }
    epoch++;
  }
  const current = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return { mode, dataOwnerId, ownerGeneration: generation };
  };
  const snapshot = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return { mode, owner: dataOwnerId, generation, dbEpoch: epoch };
  };
  const state = () => {
    const { mode, owner, generation } = snapshot();
    const authenticated = mode === 'cloud' && !!session.get(AUTH_SESSION_KEY);
    return projectHostAuthState({
      mode, owner, generation, account: { authenticated, realm: authenticated ? 'global' : null }, deviceId: null,
      accountUser: authenticated ? {
        id: cloud, name: 'Fixture', avatar: null, email: null, defaultModel: '', defaultEffort: '',
        membershipKind: 'personal', membershipRole: 'owner', orgId: null, orgName: null, orgSlug: null,
        orgLogoUrl: null, passportId: 'fixture',
      } : null,
    });
  };
  const loginSession = createOverrideSettingsFile({
    filePath: () => path.join(profile, 'app-session.json'),
    defaults: { activeMode: 'signed-out' },
    normalize: raw => ({ activeMode: String((raw as { activeMode?: unknown }).activeMode ?? 'signed-out') }),
    log: createLogger('local-mode-login'), label: 'login session',
  });
  async function authenticatedLogin() {
    const record = serializeHostSession('global', randomUUID(), 'fixture-device');
    const result = await runOwnerBoundary(boundary, {
      async dispose() { assert.equal(db, null); },
      async afterDispose() {
        await withHostOwnerCommit(commitOwner => commitLoginSessionAndOwner({
          store, sessionKey: AUTH_SESSION_KEY, previousOwnerId: null, nextOwnerId: cloud, record,
          userDataDir: profile, withVaultLock: hostAccountVaultLock(profile), commitOwner,
        }));
        open(cloud, profile);
        await loginSession.writePatchAtomic({ activeMode: 'cloud' }, { assertWritable: () => lease.assertCurrent() });
        commitVolatileAppSession('cloud', cloud, true);
      },
    });
    if (result.errors.length) throw result.errors[0];
    assert.equal(session.get(AUTH_SESSION_KEY), record);
    assert.equal(state().isAuthenticated, true);
    return record;
  }
  const initial = await authenticatedLogin();
  let drainHook: (() => void) | undefined;
  let failPublish = false;
  let wrongGeneration = false;
  let closes = 0;
  let retires = 0;
  const cutover = createLocalModeCutover({
    instanceId, profile, boundary, snapshot, admission: () => lease, holdGeneration: () => hold,
    assertWritable: () => lease.assertCurrent(),
    async beginHostOwnerHandoff() {
      assert.equal(isAppSessionBoundaryPending(), false);
      const release = beginAppSessionBoundary();
      return () => { server.resumeOwnerRequests(); release(); };
    },
    async drain(check) { check(); const pending = server.pauseOwnerRequests(); drainHook?.(); await pending; check(); },
    async closeRuntime(check) { check(); db?.close(); db = null; closes++; },
    async prepare(target, dir, check) { check(); open(target.owner, dir); },
    verifyCloudOwner(owner) { assert.equal(owner, cloud); assert.ok(store.read(AUTH_SESSION_KEY)); },
    async retireCloudSession(owner, check) {
      assert.equal(owner, cloud);
      await hostAccountVaultLock(profile)(async () => { check(); store.remove(AUTH_SESSION_KEY); retires++; });
    },
    confirmNewLocalProfile: () => false,
    publish(target) {
      if (failPublish) throw createIpcError('PRECONDITION_FAILED', 'Interrupted after disk commit');
      commitVolatileAppSession(target.mode, target.owner, true);
      if (wrongGeneration) commitVolatileAppSession(target.mode, target.owner, true);
      hold++;
    },
    state,
  });
  async function listen(mounted: boolean) {
    const server = createHostServer({
      instanceId, token, isStartupSettled: () => true, getAuthState: state,
      localMode: mounted ? cutover.localMode : undefined,
      async providers() { providers.resolve(); await unblock.promise; return []; },
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    return { server, baseUrl, client: createHostClient({ baseUrl, instanceId, token }) };
  }
  const { server, baseUrl, client } = await listen(true);
  const window = {
    id: randomUUID(), signal: new AbortController().signal,
    assertCurrent() { if (!live) throw createIpcError('PERMISSION_DENIED', 'Document retired'); },
  };
  const issue = (action: LocalAction) => cutover.authorize(window, instanceId, action, current());
  const post = async (action: LocalAction, document: string, headers = {}, url = baseUrl) => {
    const response = await fetch(url + '/api/auth/' + action, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, ...headers },
      body: JSON.stringify({ document }),
    });
    await response.arrayBuffer();
    return response.status;
  };
  const event = {} as Parameters<ReturnType<typeof createLocalModeRequest>>[0];
  const calls: string[] = [];
  const invoke = createLocalModeRequest({
    current, authorize: cutover.authorize,
    captureTrustedDocument(input) { assert.equal(input, event); return window; },
    client: {
      instanceId,
      async request(route, body, signal) {
        calls.push(route);
        const reply = await client.request(route, body, signal);
        if (route !== '/api/auth/state') throw new TypeError('Lost committed response');
        return reply;
      },
    },
  });
  await t.test('native checks and one-shot action-bound tickets reject impostors', async () => {
    const missing = await listen(false);
    for (const action of ['enter-local', 'exit-local'] as const) {
      assert.equal(await post(action, window.id, {}, missing.baseUrl), 501);
      assert.equal(await post(action, window.id, { origin: baseUrl }), 403);
      assert.equal(await post(action, window.id, { authorization: 'Bearer invalid' }), 401);
      assert.equal(await post(action, window.id, { 'x-cindy-host-instance': 'other' }), 409);
      assert.equal(await post(action, window.id), 403);
    }
    await assert.rejects(cutover.authorize(window, 'other', 'enter-local', current()));
    const ticket = await issue('enter-local');
    assert.equal(await post('exit-local', ticket.id), 403);
    assert.equal(await post('enter-local', ticket.id), 403);
    const previous = await issue('enter-local');
    epoch++;
    assert.equal(await post('enter-local', previous.id), 409);
    assert.equal(closes, 0);
  });
  for (const fault of ['hold', 'revocation', 'navigation']) {
    await t.test('rejects ' + fault + ' during drain before transition', async () => {
      drainHook = () => {
        if (fault === 'hold') hold++;
        if (fault === 'revocation') authorized = false;
        if (fault === 'navigation') live = false;
      };
      const ticket = await issue('enter-local');
      try {
        assert.equal(await post('enter-local', ticket.id), fault === 'navigation' ? 403 : 409);
      } finally { authorized = live = true; drainHook = undefined; }
      assert.equal(readHostStartupMode(profile, lease), 'cloud');
      assert.equal(closes, 0);
      assert.equal(retires, 0);
      assert.equal(isAppSessionBoundaryPending(), false);
    });
  }
  await t.test('drains a real owner request before retiring cloud and reconciles exactly one enter', async () => {
    const prior = client.request('/api/providers', {});
    await Promise.race([providers.promise, prior.then(() => assert.fail('Expected a pending owner request'))]);
    const draining = Promise.withResolvers<void>();
    drainHook = draining.resolve;
    const entering = invoke(event, 'enter-local');
    try {
      await Promise.race([draining.promise, entering.then(() => assert.fail('Expected a drain'))]);
      assert.equal(await post('exit-local', randomUUID()), 409);
      assert.equal(closes, 0);
      assert.equal(session.get(AUTH_SESSION_KEY), initial);
    } finally { unblock.resolve(); drainHook = undefined; }
    await prior;
    assert.equal((await entering).mode, 'local');
    assert.deepEqual(calls.splice(0), ['/api/auth/enter-local', '/api/auth/state']);
    assert.equal(readHostStartupMode(profile, lease), 'local');
    assert.equal(session.has(AUTH_SESSION_KEY), false);
    assert.deepEqual([closes, retires], [1, 1]);
  });
  await t.test('reconciles exit to signed-out before a distinct authenticated login', async () => {
    const generation = current().ownerGeneration;
    const result = await invoke(event, 'exit-local');
    assert.deepEqual(calls.splice(0), ['/api/auth/exit-local', '/api/auth/state']);
    assert.deepEqual([result.mode, result.owner, result.ownerGeneration], ['signed-out', null, generation + 1]);
    assert.equal(db, null);
    assert.equal(readHostStartupMode(profile, lease), 'signed-out');
    assert.deepEqual(await cutover.recover(), result);
    assert.equal(session.has(AUTH_SESSION_KEY), false);
    assert.deepEqual([closes, retires], [2, 1]);
    assert.notEqual(await authenticatedLogin(), initial);
    assert.equal(readHostStartupMode(profile, lease), 'cloud');
    assert.equal(state().owner, cloud);
  });
  await t.test('recovers a committed target without accepting a second transition', async () => {
    failPublish = true;
    const ticket = await issue('enter-local');
    assert.equal(await post('enter-local', ticket.id), 409);
    assert.throws(() => readHostStartupMode(profile, lease));
    assert.equal(isAppSessionBoundaryPending(), true);
    assert.equal(await post('enter-local', ticket.id), 409);
    failPublish = false;
    assert.equal((await cutover.recover()).mode, 'local');
    assert.equal(isAppSessionBoundaryPending(), false);
    assert.equal(readHostStartupMode(profile, lease), 'local');
  });
  await t.test('checks the normal receipt and rejects an unrelated proof, including after re-entry', async () => {
    const unused = await issue('exit-local');
    const request = createLocalModeRequest({ client, current, authorize: cutover.authorize, captureTrustedDocument: () => window });
    const generation = current().ownerGeneration;
    assert.equal((await request(event, 'exit-local')).ownerGeneration, generation + 1);
    await assert.rejects(unused.assertCommitted());
    assert.equal((await request(event, 'enter-local')).ownerGeneration, generation + 2);
    assert.equal(await post('exit-local', unused.id), 409);
    assert.equal(readHostStartupMode(profile, lease), 'local');
  });
  await t.test('refuses a published target of a different generation', async () => {
    wrongGeneration = true;
    const ticket = await issue('exit-local');
    assert.equal(await post('exit-local', ticket.id), 409);
    await assert.rejects(ticket.assertCommitted());
  });
});
