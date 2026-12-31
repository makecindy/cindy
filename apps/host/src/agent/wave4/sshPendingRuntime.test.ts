import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { PROTOCOL_VERSION as CC } from '@cindy/maker-cc-manager/protocol';
import { PROTOCOL_VERSION as PI } from '@cindy/maker-pi-manager/protocol';
import { readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createSessionControlAdmission } from '../../assembly/wiring/services.js';
import { wireRemoteSsh } from '../../assembly/wiring/remote-ssh.js';
import { createHostSshRuntime } from '../../ssh/runtime.js';
import { createOwnerBoundaryStop } from '../owner-boundary.js';
import { createSshPendingRuntime } from './sshPendingRuntime.js';
async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'group-a-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0, current: true };
  await fs.promises.mkdir(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  function window(document = 'main') {
    const lifetime = new AbortController(), stream = new AbortController();
    const checks: Array<() => boolean> = [];
    const ctx: HostIpcHandlerContext = {
      caller: 'local', nativeHostInstance: 'original', callerDocument: document, signal: stream.signal, owner,
      assertCallerAuthorized: () => lifetime.signal.throwIfAborted(),
      registerReplyCheck: check => checks.push(check), onReplyFinished: close => cleanup.push(close),
    };
    registry.bindAuthenticatedRequest(ctx, { owner, document, connection: Symbol(), signal: lifetime.signal });
    const grant = registry.capture(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease!.assertDeliveryCurrent })!;
    const hold = state.generation;
    const scope = { ...grant, assertBeforeCommit() {
      grant.assertCurrent();
      lease!.assertCurrent();
      assert.equal(state.generation, hold);
    } };
    return { ctx, scope, lifetime, stream, reply: () => checks.every(check => check()) };
  }
  const hold = () => { state.held = true; state.generation++; };
  return { db, client, dir, root, profile, window, hold, lease, state, cleanup,
    ports: { admission: () => lease, holdGeneration: () => state.generation } };
}

const key = 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade';
async function pending(t: TestContext) {
  const f = await fixture(t);
  const logger = { debug() {}, warn() {}, info() {}, error() {} };
  const configFiles = { user: path.join(f.root, 'config'), managed: path.join(f.root, 'managed') };
  fs.writeFileSync(configFiles.user, 'Host isolated\n HostName fixture.invalid\n');
  const ready = Promise.withResolvers<void>();
  const events: string[] = [];
  const actions = { onDismiss: () => {} };
  const profileDir = f.profile;
  const owner = getActiveDataOwnerPushStamp;
  const create = () => createHostSshRuntime({
    profileDir, owner, db: getCurrentDbClientSnapshot, logger, configFiles,
    isOwnerBoundaryPending: () => false, profileHold: () => null, holdGeneration: f.ports.holdGeneration,
    requestWindow: async () => { throw Error('Unexpected SSH window'); },
  }, {
    profileDir, homeDir: f.root, deviceRecord: path.join(f.dir, 'devices'), maker: () => undefined,
    busy: () => false, controlDisabled: () => true, gateway: () => null,
    logger, bundle: { cc: '', pi: '' }, publish(channel, payload) {
      if (!channel.endsWith('upgrade-available')) return;
      const { agent, available } = payload as { agent: string; available: unknown };
      if (available) {
        events.push(agent);
        if (events.length === 2) ready.resolve();
      } else { events.push('-' + agent); actions.onDismiss(); }
    },
  });
  const runtime = create(), successor = create();
  const session = createSessionControlAdmission(f.lease, owner, () => () => {});
  f.cleanup.push(() => session?.dispose(), () => runtime.close(), () => successor.close());
  const ports = { profileDir, admission: f.lease, sessionControlAdmission: session, hostSsh: runtime,
    ownerBoundary: createOwnerBoundaryStop({ beginStop() {} }),
    taskWriteAdmission: { readOwnerStamp: owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: f.ports.holdGeneration, assertWritable: () => f.lease.assertCurrent() },
  };
  const config = await readSshConfigDetailed(configFiles.user, { managedConfigPath: configFiles.managed });
  runtime.pool.directory.hydrate(config.hosts, () => {});
  const host = runtime.pool.get('isolated')!;
  const snapshot = host.snapshot.bind(host);
  t.mock.method(host, 'snapshot', () => ({ ...snapshot(), status: 'ready' }));
  t.mock.method(host, 'getStatus', () => 'ready');
  t.mock.method(host, 'captureReadyHostKey', async () => ({ fingerprint: 'fixture', assertCurrent() {} }));
  t.mock.method(host, 'exec', async (_: string, options: { label: string; beforeDispatch?(): void }) => {
    options.beforeDispatch?.();
    const protocolVersion = options.label === 'cc-manager-probe' ? CC : PI;
    const stdout = options.label.endsWith('manager-probe')
      ? 'INSTALL_DIR /fixture\nNODE_READY 22\nMGR_READY ' + JSON.stringify({ managerVersion: '0.0.0', protocolVersion })
      : 'ALIVE';
    return { stdout, stderr: '', exitCode: 0, signal: null };
  });
  const wired = wireRemoteSsh(ports);
  const { runtime: original } = wired.sshManagement(f.window().ctx);
  await ready.promise;
  const op = createSshPendingRuntime(wired);
  const list = () => original.management!.listPending().pending.map(p => p.agent).sort();
  assert.deepEqual(list(), ['cc', 'pi']);
  return { ...f, list, op, actions, events, replace() { ports.hostSsh = successor; } };
}

test('the original host registry dismisses only pi and delivers through a same-owner hold', { timeout: 15000 }, async t => {
  const f = await pending(t);
  const call = f.window();
  assert.equal(f.op('maker:remote-ssh:list', call.ctx, call.scope), null);
  const run = f.op(key, call.ctx, call.scope)!;
  f.actions.onDismiss = f.hold;
  assert.deepEqual(await run({ hostId: 'isolated', agent: 'pi' }), { ok: true });
  assert.ok(call.reply());
  f.state.held = false;
  await assert.rejects(run({ hostId: 'isolated', agent: 'cc' }));
  assert.deepEqual(f.list(), ['cc']);
  assert.deepEqual(f.events.slice(2), ['-pi']);
  f.replace();
  assert.equal(call.reply(), false);
});

test('remote, queued revoked, and stale host calls cannot touch either pending item', { timeout: 15000 }, async t => {
  const f = await pending(t);
  const call = f.window();
  assert.throws(() => f.op(key, { ...call.ctx, caller: 'remote' as never }, call.scope));
  const run = f.op(key, call.ctx, call.scope)!;
  const queued = Promise.resolve().then(() => run({ hostId: 'isolated' }));
  call.lifetime.abort();
  await assert.rejects(queued);
  const next = f.window();
  const held = f.op(key, next.ctx, next.scope)!;
  f.hold();
  f.state.held = false;
  await assert.rejects(held({ hostId: 'isolated' }));
  const last = f.window();
  const stale = f.op(key, last.ctx, last.scope)!;
  f.replace();
  await assert.rejects(stale({ hostId: 'isolated' }));
  assert.deepEqual(f.list(), ['cc', 'pi']);
});

test('losing the runtime at publication rejects the receipt without replaying cc dismissal', { timeout: 15000 }, async t => {
  const f = await pending(t);
  const call = f.window();
  const run = f.op(key, call.ctx, call.scope)!;
  f.actions.onDismiss = f.replace;
  await assert.rejects(run({ hostId: 'isolated' }));
  assert.equal(call.reply(), false);
  assert.deepEqual(f.list(), ['pi']);
  assert.deepEqual(f.events.slice(2), ['-cc']);
});
