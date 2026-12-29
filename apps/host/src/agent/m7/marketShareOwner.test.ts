import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createM7MarketClipboard } from '../../../../desktop/src/main/host-window-adapters/m7MarketClipboard.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostGhostManager } from '../../plugins-installed.js';
import { createHostServerApi } from '../../server-api.js';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { createInputQueue } from '../input-queue.mjs';
import { registerMarketShareOwner } from './marketShareOwner.js';

const pluginId = 'c' + 'a'.repeat(24);
const snapshotId = 'S'.repeat(32);
const shareId = 's'.repeat(32);
const operationId = 'local-operation-1';
const ownerId = 'sender';
const uploads = '/api/local-plugin-shares/uploads';
const publish = '/api/shares';

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'market-share-')));
  cleanup.after(() => fs.promises.rm(profile, { recursive: true, force: true }));
  const empty = async () => assert.deepEqual(fs.readdirSync(profile).filter(f => !f.startsWith(WRITER_ADMISSION_LEDGER_FILE) && f !== WRITER_ADMISSION_MARKER_FILE), []);
  const holder = await acquireHostAdmission(profile, { verifyRetirement: empty, fenceDatabases: empty }, true);
  cleanup.after(() => holder.release());
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId });
  cleanup.after(() => manager.disposeNotificationIndex());
  const queue = createInputQueue({ getOwner: getActiveDataOwnerPushStamp });
  cleanup.after(() => queue.dispose());
  const hold = async () => { queue.holdForDesktop('test'); assert.equal(await queue.releaseDesktopHold(), true); };
  const root = ownerScopedPath(profile, ownerId);
  const file = path.join(root, 'plugin-market', 'ledger.v1.json');
  const ledger = new PluginMarketLedger(file);
  ledger.upsertInstallation({ pluginId, ghostId: 'another', releaseId: 'release-1', version: '1.0.0',
    sha256: 'b'.repeat(64), scope: 'public', organizationId: null, source: 'market', installed: true,
    updatedAt: '2026-07-23T00:00:00.000Z' });
  assert.equal(ledger.installationForAuthorizationReadOnly({ ghostId: 'another' })?.releaseId, 'release-1');
  const snapshot = { schemaVersion: 1, snapshotId, ghostId: 'shared-tool', version: '1.0.0', name: 'Shared tool',
    description: null, author: null, icon: null, createdAt: '2026-10-28T00:00:00.000Z', sizeBytes: 1,
    sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64) };
  const routes: string[] = [];
  const state = { beforeReply: async (_route: string) => {}, refresh: 0, unauthorized: false, uploaded: '' };
  const server = http.createServer(async (req, res) => {
    const route = req.url!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    routes.push(route);
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    await state.beforeReply(route);
    if (state.unauthorized) return json({ error: { code: 'TOKEN_EXPIRED' } }, 401);
    if (route === '/dev-local/member-upload') {
      assert.equal(req.method, 'PUT');
      assert.equal(req.headers.authorization, undefined);
      state.uploaded = createHash('sha256').update(bytes).digest('hex');
      return json({});
    }
    const body = bytes.length ? JSON.parse(bytes.toString()) : {};
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    if (route === '/api/local-plugin-shares/' + snapshotId) return json(snapshot);
    if (route === '/api/local-plugin-shares/check') return json({ status: 'upload_required', contentSha256: body.contentSha256 });
    if (route === uploads) {
      snapshot.sha256 = body.sha256;
      snapshot.contentSha256 = body.contentSha256;
      snapshot.sizeBytes = body.sizeBytes;
      return json({ status: 'uploading', snapshotId, expiresAt, putUrl: base + '/dev-local/member-upload',
        headers: { 'Content-Type': 'application/octet-stream', 'x-oss-forbid-overwrite': 'true' } });
    }
    if (route === uploads + '/' + snapshotId + '/commit') return json({ status: 'ready', snapshotId, expiresAt, snapshot });
    assert.equal(route, publish);
    return json({ schemaVersion: 1, kind: body.kind, shareId, includeAttribution: body.includeAttribution,
      url: base + '/s/' + shareId, imageSvg: '<svg />', snapshot, plugin: { schemaVersion: 1, pluginId,
        name: 'Example', description: null, author: null, version: '1.0.0', publishedAt: '2026-10-15T00:00:00.000Z' } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const token = () => 'synthetic';
  const refresh = async () => { state.refresh++; return false; };
  const request = createHostServerApi({ token, refresh, locale: () => 'zh-CN', invalidate: async () => assert.fail() });
  const endpoints = { plugin: base, share: base, realm: 'global', region: 'global' as const, membership: 'first' };
  const link = base + '/s/' + shareId;

  function open(document: string) {
    let copied = '';
    const sender = Object.assign(new EventEmitter(), { id: 3, isFocused: () => true, isDestroyed: () => false,
      mainFrame: { frameToken: document, detached: false } });
    const event = { sender, senderFrame: sender.mainFrame };
    const registration = new AbortController();
    const adapter = createM7MarketClipboard(sender, { document, shareBase: base, signal: registration.signal,
      assertAuthorized: () => registration.signal.throwIfAborted(),
      clipboard: { writeText(value) { copied = value; }, readText: () => copied } });
    const operations = registerMarketShareOwner({
      admission: { profile, current: () => holder.admission }, manager: () => manager,
      profileHoldGeneration: () => queue.profileHoldGeneration(), assertWritable: () => assert.ok(!queue.isHeldForDesktop()),
      endpoints: () => endpoints, token, refresh, request, tempRoot: profile, version: '1.0.0', packaged: false,
    }, adapter.registration);
    cleanup.after(async () => { adapter.retire(); await operations.close(); });
    const checks: (() => boolean)[] = [];
    let controller = new AbortController();
    const auth = { valid: true };
    const call = { owner: getActiveDataOwnerPushStamp(), callerDocument: document, signal: controller.signal,
      assertCallerAuthorized() { if (!auth.valid) throw Error('retired caller'); },
      registerReplyCheck(check: () => boolean) { checks.push(check); } };
    const nextRequest = () => { controller.abort(); controller = new AbortController(); call.signal = controller.signal; };
    return { controller, nextRequest, auth, checks, operations, call, sender, copied: () => copied, copy: () => adapter.copy(event, link),
      publicShare: () => adapter.prepare(event, call.signal, () => operations['plugin-market:prepare-share'](call, pluginId)),
      detail: () => operations['plugin-market:local-share-detail'](call, snapshotId),
      release: () => operations['plugin-market:release-local-share'](call, operationId),
      local: (instance: string, approvalToken: string, confirmed: boolean) => adapter.prepare(event, call.signal,
        () => operations['plugin-market:prepare-local-share'](call, instance, operationId, { includeAttribution: false },
          { version: '1.0.0', approvalToken }, confirmed)) };
  }

  async function install() {
    const source = await writeTestCindyPackage(path.join(profile, 'example.cindy'), { schemaVersion: 3,
      minCindyVersion: '0.1.61', id: snapshot.ghostId, name: snapshot.name, kind: 'chip', version: '1.0.0',
      entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] }, { 'main.js': '' });
    const installed = await manager.install(source, { namespace: 'local', uiCapabilityApproved: true });
    assert.ok(!('rejection' in installed));
    const instance = installedGhostStoragePart(installed.ghost);
    const approval = ghostInstallApprovalToken(installed.ghost.approval);
    return (confirmed: boolean) => first.local(instance, approval, confirmed);
  }
  const first = open('original');
  return { first, open, install, root, file, routes, link, state, snapshot, endpoints, hold, holder,
    staging: () => fs.readdirSync(profile).filter(f => f.startsWith('cindy-local-share-')) };
}

test('completed share and read survive a hold change but their reply checks still require admission', async t => {
  const f = await fixture(t);
  const before = fs.readFileSync(f.file);
  f.state.beforeReply = f.hold;
  assert.equal((await f.first.publicShare()).url, f.link);
  assert.deepEqual(await f.first.detail(), f.snapshot);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.ok(f.first.checks.every(check => check()));
  f.holder.release();
  assert.deepEqual(f.first.checks.map(check => check()), [false, false]);
});

test('only the issuing registration can release a frozen package or copy its confirmed URL', async t => {
  const f = await fixture(t);
  const local = await f.install();
  const other = f.open('other');
  assert.deepEqual(await local(false), { confirmationRequired: true });
  await assert.rejects(other.operations['plugin-market:release-local-share'](f.first.call, operationId));
  f.first.nextRequest();
  let retained = false;
  f.state.beforeReply = async route => {
    if (route === uploads) {
      await other.release();
      retained = f.staging().length === 1;
    }
    if (route === publish) await f.hold();
  };
  const result = await local(true);
  assert.ok('url' in result && result.url === f.link);
  assert.equal(retained, true);
  assert.equal(f.state.uploaded, f.snapshot.sha256);
  assert.deepEqual(f.staging(), []);
  const released = f.first.release();
  await f.hold();
  await released;
  await assert.rejects(local(true));
  assert.throws(other.copy);
  f.first.copy();
  assert.equal(f.first.copied(), f.link);
  assert.equal(f.routes.filter(r => r === publish).length, 1);
});

test('navigation during upload retires the operation without issuing a link', async t => {
  const f = await fixture(t);
  const local = await f.install();
  await local(false);
  f.state.beforeReply = async route => {
    if (route === uploads) f.first.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  };
  await assert.rejects(local(true));
  await f.first.operations.close();
  assert.equal(f.routes.at(-1), uploads);
  assert.deepEqual(f.staging(), []);
  assert.throws(f.first.copy);
});

test('account change at a 401 suppresses refresh and replay', async t => {
  const f = await fixture(t);
  f.state.unauthorized = true;
  f.state.beforeReply = async () => { commitVolatileAppSession('cloud', 'other', true); };
  await assert.rejects(f.first.detail());
  assert.deepEqual([f.routes.length, f.state.refresh], [1, 0]);
});

test('membership change at a 401 suppresses refresh even with the same account', async t => {
  const f = await fixture(t);
  f.state.unauthorized = true;
  f.state.beforeReply = async () => { f.endpoints.membership = 'second'; };
  await assert.rejects(f.first.detail());
  assert.deepEqual([f.routes.length, f.state.refresh], [1, 0]);
});

for (const boundary of ['hold', 'lease', 'owner', 'caller']) {
  test(boundary + ' change at the final dispatch check sends nothing', async t => {
    const f = await fixture(t);
    const send = hostOutbound.outboundFetch;
    let attempts = 0;
    t.mock.method(hostOutbound, 'outboundFetch', async (...args: Parameters<typeof send>) => {
      attempts++;
      if (boundary === 'hold') await f.hold();
      if (boundary === 'lease') f.holder.release();
      if (boundary === 'owner') commitVolatileAppSession('cloud', 'other', true);
      if (boundary === 'caller') f.first.auth.valid = false;
      return send(...args);
    });
    await assert.rejects(f.first.publicShare());
    assert.equal(attempts, 1);
    assert.deepEqual(f.routes, []);
  });
}

for (const boundary of ['owner', 'lease', 'caller', 'abort', 'realm', 'membership', 'directory']) {
  test('rejects a committed share after change of ' + boundary, async t => {
    const f = await fixture(t);
    f.state.beforeReply = async () => {
      switch (boundary) {
        case 'owner': commitVolatileAppSession('cloud', 'other', true); break;
        case 'lease': f.holder.release(); break;
        case 'caller': f.first.auth.valid = false; break;
        case 'abort': f.first.controller.abort(); break;
        case 'realm': f.endpoints.realm = 'new'; break;
        case 'membership': f.endpoints.membership = 'new'; break;
        case 'directory': fs.renameSync(f.root, f.root + '-old'); fs.mkdirSync(f.root); break;
      }
    };
    await assert.rejects(f.first.publicShare());
    assert.equal(f.routes.length, 1);
    assert.deepEqual(f.first.checks.map(check => check()), [false]);
    assert.throws(f.first.copy);
  });
}
