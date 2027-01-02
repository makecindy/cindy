import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../../desktop/src/main/profile/profileRegistryModel.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../../desktop/src/shared/ghost.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { createSessionControlAdmission } from '../../assembly/wiring/services.js';
import { createHostConfirmations } from '../../host-confirmations.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostGhostManager } from '../../plugins-installed.js';
import { createHostPluginRuntime } from '../../plugins/runtime.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServerApi } from '../../server-api.js';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostWriteAdmission } from '../profile-hold.js';
import { createAccountMarketOwnerBridge } from './accountMarketOwnerBridge.js';
import { createMarketShareRuntimeCore } from './marketShareRuntimeCore.js';

const pluginId = 'c' + 'a'.repeat(24);
const snapshotId = 'S'.repeat(32);
const shareId = 's'.repeat(32);
const operationId = 'market-share-op-' + '1'.repeat(16);
const pluginBase = 'https://plugins.invalid';
const shareBase = 'https://share.invalid';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };

async function setup(t: TestContext, mode: 'cloud' | 'local') {
  const cleanup = lifoCleanup(t);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'market-share-core-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'empty');
  const tempRoot = path.join(root, 'share-temp');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  fs.mkdirSync(tempRoot);

  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  const prevEndpointDir = process.env.CINDY_HOST_ENDPOINT_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  process.env.CINDY_HOST_ENDPOINT_DIR = root;
  cleanup.after(async () => {
    if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData;
    if (prevEndpointDir === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = prevEndpointDir;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  for (const file of ['endpoint.json', 'endpoint.global.json']) {
    fs.writeFileSync(path.join(root, file), JSON.stringify({
      authApiBaseUrl: 'https://auth.invalid',
      pluginApiBaseUrl: pluginBase,
      shareBaseUrl: shareBase,
    }));
  }

  const state = {
    held: false,
    generation: 0,
    token: mode === 'cloud' ? 'synthetic-token' : null as string | null,
    notFoundDetail: false,
    beforeDispatch: undefined as undefined | ((url: string, method: string) => void | Promise<void>),
    uploadedSha: '',
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    verifyRetirement: async dir => ({
      profile: dir, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [],
    }),
  }, () => state.held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);

  const ownerId = mode === 'cloud' ? 'owner-cloud' : LOCAL_PROFILE_DATA_OWNER_ID;
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId, mode });
  commitVolatileAppSession(mode, ownerId, true);
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const manager = createHostGhostManager({ userDataDir: profile, ownerId });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() { assert.fail('credential write'); }, remove() { assert.fail('credential delete'); } },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());

  const pkg = await writeTestCindyPackage(path.join(root, 'shared-tool.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'shared-tool', name: 'Shared tool', kind: 'chip',
    version: '1.0.0', entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  }, { 'main.js': 'export {}' });
  const installed = await manager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const instanceId = installedGhostStoragePart(installed.ghost);
  const expected = { version: '1.0.0', approvalToken: ghostInstallApprovalToken(installed.ghost.approval) };

  const snapshot = {
    schemaVersion: 1 as const, snapshotId, ghostId: 'shared-tool', version: '1.0.0', name: 'Shared tool',
    description: null, author: null, icon: null, createdAt: '2026-12-17T00:00:00.000Z',
    sizeBytes: 1, sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64),
  };
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, check: () => void) => {
    const dest = new URL(url);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    await state.beforeDispatch?.(url, method);
    check();
    calls.push({ url, method, auth: headers.get('authorization') });
    if (dest.pathname === '/objects/upload') {
      assert.equal(method, 'PUT');
      assert.equal(headers.get('authorization'), null);
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
      state.uploadedSha = createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    if (dest.pathname === `/api/local-plugin-shares/${snapshotId}`) {
      if (state.notFoundDetail) {
        return Response.json({ error: { code: 'LOCAL_SHARE_NOT_FOUND', message: 'missing' } }, { status: 404 });
      }
      return Response.json(snapshot);
    }
    if (dest.pathname === '/api/local-plugin-shares/check') {
      return Response.json({ status: 'upload_required', contentSha256: body.contentSha256 });
    }
    if (dest.pathname === '/api/local-plugin-shares/uploads') {
      Object.assign(snapshot, { sha256: body.sha256, contentSha256: body.contentSha256, sizeBytes: body.sizeBytes });
      return Response.json({
        status: 'uploading', snapshotId, expiresAt,
        putUrl: 'https://objects.invalid/objects/upload',
        headers: { 'Content-Type': 'application/octet-stream', 'x-oss-forbid-overwrite': 'true' },
      });
    }
    if (dest.pathname === `/api/local-plugin-shares/uploads/${snapshotId}/commit`) {
      return Response.json({ status: 'ready', snapshotId, expiresAt, snapshot });
    }
    if (dest.pathname === '/api/shares/' + shareId) {
      return Response.json({ schemaVersion: 1, kind: 'plugin', url: shareBase + '/s/' + shareId,
        plugin: { schemaVersion: 1, pluginId, name: 'Public Tool', description: null, author: null, version: '1.0.0', publishedAt: '2026-12-17T00:00:00.000Z' } });
    }
    if (dest.pathname === '/api/shares') {
      return Response.json({
        schemaVersion: 1, kind: body.kind, shareId, includeAttribution: body.includeAttribution,
        url: `${shareBase}/s/${shareId}`, imageSvg: '<svg />', snapshot,
        plugin: { schemaVersion: 1, pluginId, name: 'Public Tool', description: null, author: null, version: '1.0.0', publishedAt: '2026-12-17T00:00:00.000Z' },
        ...(body.includeAttribution ? { attribution: { displayName: 'Dash' } } : {}),
      });
    }
    throw new Error('Unexpected URL: ' + url);
  });

  const db = new Database(path.join(root, 'vault.db'));
  cleanup.after(() => db.close());
  db.exec('CREATE TABLE vault (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const vault = {
    read: (id: string) => (db.prepare('SELECT value FROM vault WHERE id = ?').pluck().get(id) as string | undefined) ?? null,
    write: (id: string, value: string) => { db.prepare('INSERT OR REPLACE INTO vault VALUES (?, ?)').run(id, value); },
    remove: (id: string) => { db.prepare('DELETE FROM vault WHERE id = ?').run(id); },
  };
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const readStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(lease, readStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  cleanup.after(() => sessionControlAdmission.dispose());

  const serverApi = createHostServerApi({
    token: () => state.token,
    locale: () => 'zh-CN',
    refresh: async () => false,
    invalidate: async () => {},
  });

  const accountBridge = mode === 'cloud' ? createAccountMarketOwnerBridge({
    store: vault,
    profileDir: profile,
    buildRegion: 'global',
    admission: () => lease,
    owner() {
      const stamp = getActiveDataOwnerPushStamp();
      return { id: stamp.dataOwnerId, epoch: stamp.ownerGeneration, realm: 'global', passportId: stamp.dataOwnerId && 'passport-' + stamp.dataOwnerId };
    },
    document: () => assert.fail('Unexpected lifecycle call'),
    profileHoldGeneration: () => state.generation,
    assertWritable: writable.assertWritable,
    accessToken: () => state.token ?? assert.fail('Missing token'),
    clientOptions: () => assert.fail('Unexpected auth client'),
    logWarn: msg => assert.fail(msg),
  }) : undefined;
  if (accountBridge) cleanup.after(() => accountBridge.close());

  const confirmations = createHostConfirmations({ current: () => !!readStamp() });
  cleanup.after(() => confirmations.close());

  const core = createMarketShareRuntimeCore({
    profileDir: profile,
    tempRoot: () => tempRoot,
    market: {
      profileDir: profile,
      admission: lease,
      sessionControlAdmission,
      plugins: runtime,
      serverApi,
      layout: { version: '1.2.3', configDir: root, packaged: true },
      get currentSessionToken() { return state.token; },
      account: { authenticated: mode === 'cloud', realm: 'global' },
      accountUser: mode === 'cloud' ? { id: ownerId, membershipKind: 'personal', orgId: null, orgSlug: null } : null,
      hostWriteRefusal: writable.reason,
      inputQueue: { profileHoldGeneration: () => state.generation, profileHoldReason: writable.reason },
    },
    account: accountBridge ? () => accountBridge : undefined,
    admission: () => lease,
    profileHoldGeneration: () => state.generation,
    assertWritable: writable.assertWritable,
    scope(req) {
      const captured = confirmations.captureDocument(req, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent ?? lease.assertCurrent });
      if (!captured) return null;
      const hold = state.generation;
      return {
        ...captured,
        assertBeforeCommit() {
          captured.assertCurrent();
          writable.assertWritable();
          lease.assertCurrent();
          assert.equal(hold, state.generation);
        },
      };
    },
  });
  cleanup.after(() => core.close());

  function openDocument() {
    const doc = randomUUID();
    const owner = getActiveDataOwnerPushStamp();
    const disconnect = confirmations.connect('local-api:test', () => true);
    cleanup.after(disconnect);
    const handle = disconnect.registerDocument(doc, owner, () => true)!;
    const req = (): HostIpcHandlerContext => {
      const controller = new AbortController();
      const checks: Array<() => boolean> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local',
        callerDocument: doc,
        nativeHostInstance: 'host',
        owner,
        signal: controller.signal,
        assertCallerAuthorized() { if (controller.signal.aborted) throw new Error('aborted'); },
        registerReplyCheck(fn) { checks.push(fn); },
        onReplyFinished() {},
      };
      assert.equal(handle.bindAuthenticatedRequest(ctx), true);
      return ctx;
    };
    return { doc, req, retire: () => handle.retire() };
  }

  return {
    core, state, calls, instanceId, expected, openDocument,
    stagingEntries: () => fs.readdirSync(tempRoot),
  };
}

test('a public group preview reads anonymously from the configured share endpoint only', async t => {
  const f = await setup(t, 'cloud');
  const win = f.openDocument();
  const channel = 'plugin-market:public-share-preview';
  assert.equal(await f.core.invoke(channel, win.req(), ['https://other.invalid/s/' + shareId]), null);
  assert.equal(f.calls.length, 0);
  f.state.beforeDispatch = async () => { throw new Error('offline'); };
  await assert.rejects(f.core.invoke(channel, win.req(), [shareBase + '/s/' + shareId]), /SHARE_READ_FAILED/);
  f.state.beforeDispatch = undefined;
  assert.deepEqual(await f.core.invoke(channel, win.req(), [shareBase + '/s/' + shareId]), {
    pluginId, name: 'Public Tool', description: null,
  });
  assert.deepEqual(f.calls, [{ url: shareBase + '/api/shares/' + shareId, method: 'GET', auth: null }]);
});

test('cloud mode runs all four sharing channels with hold, staging cleanup, and passthrough error mapping', async t => {
  const f = await setup(t, 'cloud');
  const win = f.openDocument();

  const publicShare = await f.core.invoke('plugin-market:prepare-share', win.req(), [pluginId, { includeAttribution: true }]);
  assert.deepEqual(publicShare, {
    title: 'Public Tool', url: `${shareBase}/s/${shareId}`, imageSvg: '<svg />', attribution: { displayName: 'Dash' },
  });
  assert.equal(f.calls.at(-1)?.auth, 'Bearer synthetic-token');

  const detail = await f.core.invoke('plugin-market:local-share-detail', win.req(), [snapshotId]);
  assert.equal((detail as { snapshotId: string }).snapshotId, snapshotId);

  f.state.notFoundDetail = true;
  await assert.rejects(
    f.core.invoke('plugin-market:local-share-detail', win.req(), [snapshotId]),
    error => isIpcError(error) && error.code === 'SHARE_READ_FAILED',
  );
  f.state.notFoundDetail = false;

  const confirm = await f.core.invoke('plugin-market:prepare-local-share', win.req(), [
    f.instanceId, operationId, { includeAttribution: false }, f.expected, false,
  ]);
  assert.deepEqual(confirm, { confirmationRequired: true });
  assert.deepEqual(f.stagingEntries(), []);

  let sawStagedDuringUpload = false;
  f.state.beforeDispatch = (url, method) => {
    if (method === 'PUT' && url.includes('/objects/upload')) {
      sawStagedDuringUpload = f.stagingEntries().length > 0;
    }
  };
  const published = await f.core.invoke('plugin-market:prepare-local-share', win.req(), [
    f.instanceId, operationId, { includeAttribution: false }, f.expected, true,
  ]);
  f.state.beforeDispatch = undefined;
  assert.deepEqual(published, { title: 'Shared tool', url: `${shareBase}/s/${shareId}`, imageSvg: '<svg />' });
  assert.equal(sawStagedDuringUpload, true);
  assert.ok(f.state.uploadedSha.length === 64);
  assert.deepEqual(f.stagingEntries(), []);

  await f.core.invoke('plugin-market:release-local-share', win.req(), [operationId]);
  await assert.rejects(f.core.invoke('plugin-market:release-local-share', win.req(), [operationId]));

  f.state.held = true;
  f.state.generation++;
  await assert.rejects(f.core.invoke('plugin-market:prepare-share', win.req(), [pluginId, { includeAttribution: false }]));
  f.state.held = false;

  const op2 = 'market-share-op-' + '2'.repeat(16);
  const confirm2 = await f.core.invoke('plugin-market:prepare-local-share', win.req(), [
    f.instanceId, op2, { includeAttribution: false }, f.expected, false,
  ]);
  assert.deepEqual(confirm2, { confirmationRequired: true });
  win.retire();
  await f.core.close();
  assert.deepEqual(f.stagingEntries(), []);
});

test('local mode allows anonymous prepare-share and rejects cloud-only local sharing channels', async t => {
  const f = await setup(t, 'local');
  const win = f.openDocument();

  const share = await f.core.invoke('plugin-market:prepare-share', win.req(), [pluginId, { includeAttribution: false }]);
  assert.deepEqual(share, { title: 'Public Tool', url: `${shareBase}/s/${shareId}`, imageSvg: '<svg />' });
  assert.equal(f.calls.at(-1)?.auth, null);

  await assert.rejects(
    f.core.invoke('plugin-market:local-share-detail', win.req(), [snapshotId]),
    error => isIpcError(error) && error.code === 'ACCOUNT_REAUTH_REQUIRED',
  );
  await assert.rejects(
    f.core.invoke('plugin-market:prepare-local-share', win.req(), [
      f.instanceId, operationId, { includeAttribution: false }, f.expected, false,
    ]),
    error => isIpcError(error) && error.code === 'ACCOUNT_REAUTH_REQUIRED',
  );
  await assert.rejects(f.core.invoke('plugin-market:release-local-share', win.req(), [operationId]));

  f.state.held = true;
  f.state.generation++;
  await assert.rejects(f.core.invoke('plugin-market:prepare-share', win.req(), [pluginId]));
});
