import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { replacePinnedSibling } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createLocalMarketSharing } from '../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginLifecycle } from './plugin-lifecycle-stage5.js';

const owner = 'receiver';
const snapshotId = 'S'.repeat(32);
const base = 'https://plugins.invalid';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const manifest = (version: string) => ({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'shared-tool', name: 'Shared tool',
  kind: 'chip', version, entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });
const approve = Object.assign(async () => true, { uiCapabilityApproval: true });

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-share-receiver-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  const lease = { active: true };
  const domain = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => ({ profile, assertCurrent() { assert.ok(lease.active, 'lease revoked'); } }) });
  const write = (version: string) => writeTestCindyPackage(path.join(profile, version + '.cindy'), manifest(version), { 'main.js': '' });
  return { profile, runtime, manager, lease, domain, write };
}

test('same-source explicit confirmation precedes the installed file and receipt update', async t => {
  const { manager, domain, write, runtime } = await fixture(t);
  const installed = await manager.install(await write('1.0.0'), { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const original = installed.ghost;
  const file = await write('2.0.0');
  const probe = await manager.inspect(file);
  assert.ok(!('rejection' in probe));
  assert.equal(runtime.localUpdateSource(original, probe).sourceChanged, false);
  const options = { expectedInstalledInstanceId: installedGhostStoragePart(original), expectedPackageSha256: probe.packageSha256,
    expectedInstalledApproval: ghostInstallApprovalToken(original.approval), alwaysConfirm: true };
  const before = await fs.readFile(path.join(original.dir, 'ghost.json'));
  let prompts = 0;
  await assert.rejects(domain.update(file, options, async () => { prompts++; return false; }));
  assert.equal(prompts, 1);
  assert.deepEqual(await fs.readFile(path.join(original.dir, 'ghost.json')), before);
  assert.deepEqual(manager.listReadOnly()[0]?.approval, original.approval);
  assert.equal((await domain.update(file, options, approve)).ghost.manifest.version, '2.0.0');
});

test('receiver validates its download ticket and rechecks the original authority at placement', async t => {
  let host = await fixture(t);
  const { profile, manager, write } = host;
  const bytes = await fs.readFile(await write('1.0.0'));
  const snapshot = { schemaVersion: 1, snapshotId, ghostId: 'shared-tool', version: '1.0.0', sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length, contentSha256: '', createdAt: new Date().toISOString(), name: 'Shared tool', description: null, author: null, icon: null };
  const senderDir = path.join(profile, 'sender');
  await fs.mkdir(senderDir);
  await fs.writeFile(path.join(senderDir, 'ghost.json'), JSON.stringify(manifest('1.0.0')));
  await fs.writeFile(path.join(senderDir, 'main.js'), '');
  const senderGhost = { dir: senderDir, enabled: true, manifest: manifest('1.0.0'), approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' } } as InstalledGhost;
  const shareId = 'A'.repeat(32), operationId = 'sender-operation-123';
  let copied = '';
  const sender = createLocalMarketSharing({ list: () => [senderGhost], tempRoot: () => profile, objectUrls: () => undefined,
    inspect: manager.inspect.bind(manager), region: () => 'global', allowClipboard(url) { copied = url; }, async put() { assert.fail(); },
    access: check => ({ owner: 'sender', realm: 'global', shareBaseUrl: base, assertCurrent() { check?.(); },
      async request(_service, route, _method, body) {
        if (route === '/api/local-plugin-shares/check') {
          snapshot.contentSha256 = (body as { contentSha256: string }).contentSha256;
          return { status: 'ready', contentSha256: snapshot.contentSha256, snapshot };
        }
        assert.equal(route, '/api/shares');
        return { schemaVersion: 1, kind: 'local-plugin', includeAttribution: false, shareId, url: base + '/s/' + shareId, imageSvg: '<svg />', snapshot };
      } }) });
  try {
    await sender.prepareLocalPluginShare(1, senderGhost.manifest.id, operationId, { includeAttribution: false },
      { version: snapshot.version, approvalToken: ghostInstallApprovalToken(senderGhost.approval) }, false);
    assert.equal(copied, base + '/s/' + shareId);
    await sender.releaseLocalPluginShare(1, operationId);
  } finally { await sender.close(); }

  for (const scenario of ['denied', 'expired', 'ticket-owner', 'digest', 'content', 'corrupt-bytes', 'released',
    'origin', 'released-during-fetch', 'file-replaced', 'lease-before-write', 'account-before-write', 'valid']) {
    const scope = { owner, document: 'receiver-window', holdGeneration: 1, realm: 'global', serverRoot: base };
    if (scenario === 'valid') host = await fixture(t);
    const { domain, lease } = host;
    lease.active = true;
    let replacement: string | undefined;
    let live = true, requests = 0, downloads = 0, prompts = 0;
    const entries = domain.bindLocalShare({
      authority: { scope: () => scope, assertCurrent() { assert.ok(live, 'document released'); } },
      local: { tempRoot: () => profile, objectUrls: () => undefined, access: () => ({
        owner: scenario === 'ticket-owner' ? 'sibling' : owner, realm: 'global', shareBaseUrl: base,
        assertCurrent() {}, async request(service, route) {
          requests++;
          assert.deepEqual([service, route], ['plugin', '/api/local-plugin-shares/' + snapshotId + '/download']);
          if (scenario === 'denied') throw new Error('ticket denied');
          if (scenario === 'released') live = false;
          if (scenario === 'origin') scope.serverRoot += '/new';
          return { ...snapshot, sha256: scenario === 'digest' ? '0'.repeat(64) : snapshot.sha256,
            contentSha256: scenario === 'content' ? '0'.repeat(64) : snapshot.contentSha256,
            url: base + '/object', expiresAt: new Date(Date.now() + (scenario === 'expired' ? -5000 : 60000)).toISOString() };
        } }) },
      fetch: async () => {
        downloads++;
        if (scenario === 'released-during-fetch') live = false;
        return new Response(new Uint8Array(scenario === 'corrupt-bytes' ? Buffer.alloc(bytes.length) : bytes));
      },
    }, async () => {
      prompts++;
      if (scenario === 'file-replaced') {
        const directory = (await fs.readdir(profile)).find(name => name.startsWith('cindy-shared-plugin-install-'));
        assert.ok(directory);
        replacement = path.join(profile, directory, 'package.cindy');
        const original = await fs.lstat(replacement, { bigint: true });
        await replacePinnedSibling(replacement, replacement + '.original', original.ino, false);
        await fs.writeFile(replacement, 'replacement');
      }
      if (scenario === 'lease-before-write') lease.active = false;
      if (scenario === 'account-before-write') commitVolatileAppSession('cloud', 'sibling', true);
      return true;
    });
    const invoke = entries['plugin-market:install-local-share'](snapshotId, snapshot);
    if (scenario === 'valid') {
      assert.equal((await invoke).ghost.manifest.id, snapshot.ghostId);
      assert.equal(host.manager.listReadOnly().length, 1);
    } else {
      await assert.rejects(invoke, Error, scenario);
      assert.deepEqual(host.manager.listReadOnly(), [], scenario);
    }
    assert.equal(requests, scenario === 'ticket-owner' ? 0 : 1, scenario);
    assert.equal(downloads, ['valid', 'file-replaced', 'lease-before-write', 'account-before-write', 'corrupt-bytes', 'released-during-fetch'].includes(scenario) ? 1 : 0, scenario);
    assert.equal(prompts, ['valid', 'file-replaced', 'lease-before-write', 'account-before-write'].includes(scenario) ? 1 : 0, scenario);
    if (replacement) {
      assert.equal(await fs.readFile(replacement, 'utf8'), 'replacement');
      await fs.rm(path.dirname(replacement), { recursive: true });
    }
    assert.ok(!(await fs.readdir(profile)).some(name => name.startsWith('cindy-shared-plugin-install-')));
  }
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const proof = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.equal(proof.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
    assert.ok(proof.first.some((ms: number) => ms > 0));
    t.diagnostic('slow-fs seed=' + proof.seed + ' delays-ms=' + proof.first.join(','));
  }
});

for (const boundary of ['first response chunk', 'publication', 'foreign part', 'existing target', 'published successor'] as const) {
  test(`receiver protects the staged package at the ${boundary} boundary`, async t => {
    const { profile, domain, manager, write, lease } = await fixture(t);
    const bytes = await fs.readFile(await write('1.0.0'));
    const snapshot = { schemaVersion: 1, snapshotId, ghostId: 'shared-tool', version: '1.0.0',
      sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length,
      createdAt: new Date().toISOString(), name: 'Shared tool', description: null, author: null, icon: null };
    let staged = '', maxBytes = 0, published = 0, requests = 0;
    const controller = domain.bindLocalShare({
      authority: {
        scope: () => ({ owner, realm: 'global', document: 'original', holdGeneration: 1, serverRoot: base }),
        assertCurrent() {
          if (!staged || boundary === 'existing target' || published) return;
          const current = fsSync.lstatSync(staged, { bigint: true, throwIfNoEntry: false });
          if (!current) return;
          published++;
          if (boundary === 'published successor') {
            replacePinnedSibling(staged, staged + '.original', current.ino, true);
            fsSync.writeFileSync(staged, 'successor');
          }
        },
      },
      local: { tempRoot: () => profile, objectUrls: () => undefined, access: () => ({
        owner, realm: 'global', shareBaseUrl: base, assertCurrent() {},
        async request() { return { ...snapshot, url: base + '/object', expiresAt: new Date(Date.now() + 60000).toISOString() }; },
      }) },
      fetch: async () => {
        requests++;
        const dir = (await fs.readdir(profile)).find(name => name.startsWith('cindy-shared-plugin-install-'));
        assert.ok(dir);
        staged = path.join(profile, dir, 'package.cindy');
        if (boundary === 'foreign part') await fs.writeFile(staged + '.part', 'previous writer');
        if (boundary === 'existing target') await fs.writeFile(staged, 'existing');
        let sent = false;
        return new Response(new ReadableStream<Uint8Array>({
          async pull(stream) {
            if (sent) {
              maxBytes = (await fs.stat(staged + '.part')).size;
              if (boundary === 'publication') lease.active = false;
              stream.close();
              return;
            }
            sent = true;
            if (boundary === 'first response chunk') lease.active = false;
            stream.enqueue(new Uint8Array(bytes));
          },
        }, { highWaterMark: 0 }));
      },
    }, approve);
    const pending = controller['plugin-market:install-local-share'](snapshotId, snapshot);
    await assert.rejects(pending, ['first response chunk', 'publication'].includes(boundary)
      ? /lease revoked/
      : boundary === 'existing target'
        ? { code: 'EEXIST' }
        : Error);
    assert.equal(requests, 1);
    assert.deepEqual(manager.listReadOnly(), []);
    if (boundary === 'first response chunk' || boundary === 'publication') {
      assert.equal(maxBytes, boundary === 'publication' ? bytes.length : 0);
      assert.equal(published, 0);
      await assert.rejects(fs.stat(staged), { code: 'ENOENT' });
    } else if (boundary === 'foreign part') {
      assert.equal(published, 0);
      await assert.rejects(fs.stat(staged), { code: 'ENOENT' });
      assert.equal(await fs.readFile(staged + '.part', 'utf8'), 'previous writer');
      await fs.unlink(staged + '.part');
    } else if (boundary === 'existing target') {
      assert.equal(published, 0);
      assert.equal(await fs.readFile(staged, 'utf8'), 'existing');
    } else {
      assert.equal(published, 1);
      assert.equal(await fs.readFile(staged, 'utf8'), 'successor');
    }
    for (const suffix of ['.part', '.meta.json', '.meta.json.tmp']) {
      await assert.rejects(fs.stat(staged + suffix), { code: 'ENOENT' });
    }
  });
}
