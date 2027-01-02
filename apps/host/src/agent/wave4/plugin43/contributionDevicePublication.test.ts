import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { ghostInstallApprovalToken } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createHostRemotePluginManagement } from '../../../plugins/remote-management.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { bootContributionHostFixture, type ContributionFixtureState } from '../../../test-support/contribution-execution-peer.js';
import { httpDouble, OPERATION } from './contributionBackend.fixture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const peerScript = path.resolve(here, '../../../test-support/contribution-execution-peer.ts');
const PHONE = 'device-phone-1';
const TABLET = 'device-tablet-2';

function runPeer(root: string, payload: object): Promise<Record<string, unknown>> {
  const env: NodeJS.ProcessEnv = { CINDY_HOST_APP_DATA_DIR: root };
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'TSX_DISABLE_CACHE', 'CINDY_TEST_HEADLESS_ONLY',
    'CINDY_TEST_SLOW_FS', 'CINDY_TEST_SLOW_FS_SEED', 'CINDY_TEST_SLOW_FS_MIN_MS', 'CINDY_TEST_SLOW_FS_MAX_MS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, peerScript, JSON.stringify(payload)], {
      cwd: path.resolve(here, '../../../..'), env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(out).toString('utf8').trim();
      if (code !== 0) return reject(new Error(`Peer exited with ${code}: ${Buffer.concat(err).toString('utf8')}`));
      resolve(JSON.parse(stdout.split('\n').filter(Boolean).at(-1) ?? 'null'));
    });
  });
}

async function createDeviceHarness(context: TestContext, options: { withExecution?: boolean } = {}) {
  const t = lifoCleanup(context);
  const backend = await httpDouble(context);
  const ownerId = 'fixture';
  backend.switchUser(ownerId);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'contrib-device-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const tempDir = path.join(root, 'temp');
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  for (const dir of [tempDir, profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
      assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay in parent process');
      context.diagnostic(`parent fs seed=${sample.seed} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`);
    }
  });
  const state: ContributionFixtureState = {
    held: false, generation: 0, current: true, drained: true,
    afterFetch: async () => {}, beforeReply: async () => {},
  };
  let instanceId = '';
  const boot = await bootContributionHostFixture({
    root, profile, importSource, tempDir, backendOrigin: backend.origin, ownerId,
    instancePrefix: 'host-device-', execChannel: 'test:contribution-device', withExecution: options.withExecution,
    customFetch: async (url, init) => {
      const response = await fetch(url, init);
      await state.afterFetch(new URL(typeof url === 'string' || url instanceof URL ? url : url.url).pathname);
      return response;
    },
    onManager: async manager => {
      const pkgPath = await writeTestCindyPackage(path.join(root, 'sample.cindy'), {
        schemaVersion: 3, minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip',
        version: '1.0.0', entry: 'main.js',
        tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
      }, { 'main.js': 'export default 1;\n' });
      const installed = await manager.install(pkgPath, { namespace: 'local', uiCapabilityApproved: true });
      assert.ok(!('rejection' in installed), JSON.stringify(installed));
      instanceId = installedGhostStoragePart(installed.ghost);
    },
    registerCleanup: t.after, state,
  });

  const links = new Map<string, { up: boolean; access: number; epoch: number }>();
  const link = (peer: string) => {
    let entry = links.get(peer);
    if (!entry) links.set(peer, entry = { up: true, access: 0, epoch: 0 });
    return entry;
  };
  const captureReceipt = (peer: string) => {
    const { access } = link(peer);
    return () => link(peer).access === access;
  };
  const captureLink = (peer: string) => {
    const visible = captureReceipt(peer);
    const { epoch } = link(peer);
    return () => visible() && link(peer).up && link(peer).epoch === epoch;
  };
  const management = createHostRemotePluginManagement({
    runtime: boot.plugins,
    capture: captureLink,
    captureLink,
    captureReceipt,
    publication: () => boot.owners.devicePublication(),
  });

  async function invoke(peer: string, actionId: string, input: Record<string, unknown>, target?: string) {
    const request = {
      collectionId: 'plugins', actionId, input,
      ...(target ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: target } } : {}),
    };
    const response = await runDeviceLinkInvokeContext({ controllerDeviceId: peer, channel: REMOTE_RESOURCE_INVOKE_CHANNEL },
      () => management.provider.invoke!({ controllerDeviceId: peer }, request as never));
    return response.result as Record<string, any>;
  }
  function expected() {
    const ghost = boot.plugins.getGhost(instanceId)!;
    return { expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval), expectedVersion: ghost.manifest.version };
  }
  const device = (peer: string) => ({
    prepare: () => invoke(peer, 'management:publish-prepare', expected(), instanceId),
    submit: (preparedId: string) => invoke(peer, 'management:publish-submit', { preparedId }),
    status: (preparedId: string) => invoke(peer, 'management:publish-status', { preparedId }),
    discard: (preparedId: string) => invoke(peer, 'management:publish-discard', { preparedId }),
    snapshot: () => invoke(peer, 'management:snapshot', {}),
    drop() { link(peer).up = false; },
    reconnect() { const entry = link(peer); entry.up = true; entry.epoch++; },
    revoke() { link(peer).access++; },
  });

  async function tempCount(count: number, message: string) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && fs.readdirSync(tempDir).length > count) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(fs.readdirSync(tempDir).length, count, message);
  }
  const tempEmpty = () => tempCount(0, 'Expected no prepared artifact left behind');
  async function settled(phone: ReturnType<typeof device>, preparedId: string) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const status = await phone.status(preparedId);
      if (status.stage !== 'pending') return status;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`Submission ${preparedId} did not settle in time`);
  }
  return {
    root, profile, importSource, tempDir, ownerId, backend, state, boot, device, tempEmpty, tempCount, settled, instanceId: () => instanceId,
    management,
    commits: () => backend.hits.filter(hit => hit.path.endsWith('/commit')).length,
    prepares: () => backend.hits.filter(hit => hit.path.endsWith('/prepare')).length,
    journal(): string | null {
      const dir = path.join(boot.ownerRoot, 'plugin-contributions');
      const found = fs.existsSync(dir) && fs.readdirSync(dir).find(name => name.startsWith('pending-') && name.endsWith('.v1.json'));
      return found ? path.join(dir, found) : null;
    },
  };
}

test('a phone prepares, explicitly submits and reads its own receipt through the single Host contribution executor', async t => {
  const f = await createDeviceHarness(t);
  const phone = f.device(PHONE);
  const tablet = f.device(TABLET);

  const prepared = await phone.prepare();
  const { preview } = prepared;
  assert.ok(preview?.preparedId, JSON.stringify(prepared));
  assert.equal(preview.instanceId, f.instanceId());
  assert.equal(fs.readdirSync(f.tempDir).length, 1);
  assert.equal(f.prepares(), 0, 'preview never reaches the service before an explicit submit');

  await assert.rejects(tablet.submit(preview.preparedId), /no longer available/);
  await assert.rejects(tablet.discard(preview.preparedId), /no longer available/);
  const publication = f.boot.owners.devicePublication()!;
  const tabletCaller = { peer: TABLET, current: () => true, visible: () => true };
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: TABLET, channel: REMOTE_RESOURCE_INVOKE_CHANNEL },
    () => publication.submit(preview.preparedId, async () => {}, tabletCaller)), /Original contribution executor unavailable/);
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: TABLET, channel: REMOTE_RESOURCE_INVOKE_CHANNEL },
    () => publication.submit(preview.preparedId, async () => {}, { ...tabletCaller, peer: PHONE })), /same-account device link/);
  await assert.rejects(publication.submit(preview.preparedId, async () => {}, { ...tabletCaller, peer: PHONE }), /same-account device link/);

  assert.equal((await phone.submit(preview.preparedId)).stage, 'pending');
  assert.deepEqual(await f.settled(phone, preview.preparedId), { stage: 'submitted' });
  await assert.rejects(tablet.status(preview.preparedId), /no longer available/);
  assert.deepEqual(await phone.submit(preview.preparedId), { stage: 'submitted' }, 'a repeated tap never resubmits');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.tempEmpty();
});

test('discard, expiry, revoked access, a dropped link, hold and an account switch release unsubmitted drafts without writing', async t => {
  const f = await createDeviceHarness(t);
  const phone = f.device(PHONE);

  const first = (await phone.prepare()).preview;
  assert.deepEqual(await phone.discard(first.preparedId), { discarded: true });
  assert.deepEqual(await phone.status(first.preparedId), { stage: 'failed', errorCode: 'MUTATION_CANCELLED' });
  await assert.rejects(phone.submit(first.preparedId), /no longer available/);
  await f.tempEmpty();

  const expiring = (await phone.prepare()).preview;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  await assert.rejects(phone.submit(expiring.preparedId), /no longer available/);
  t.mock.timers.reset();
  await f.tempEmpty();

  const revoked = (await phone.prepare()).preview;
  phone.revoke();
  await assert.rejects(phone.submit(revoked.preparedId), /no longer available/);
  await phone.prepare().then(result => phone.discard(result.preview.preparedId));
  await f.tempEmpty();

  const dropped = (await phone.prepare()).preview;
  phone.drop();
  phone.reconnect();
  await assert.rejects(phone.submit(dropped.preparedId), /no longer available/);
  const fresh = (await phone.prepare()).preview;
  await f.tempCount(1, 'the draft of the lost link is released once the new link is admitted');

  f.state.held = true;
  f.state.generation++;
  assert.equal((await phone.submit(fresh.preparedId)).stage, 'failed');
  f.state.held = false;
  await f.tempEmpty();

  const switched = (await phone.prepare()).preview;
  f.boot.auth.switchAccount('someone-else');
  assert.equal((await phone.submit(switched.preparedId)).stage, 'failed');
  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('phones are offered publishing only while the Host contribution executor is attached', async t => {
  const live = await createDeviceHarness(t);
  const snapshot = await live.device(PHONE).snapshot();
  assert.equal(snapshot.communityPublication, true);
  assert.ok(snapshot.ghosts.some((ghost: { publishingSource?: unknown }) => ghost.publishingSource));

  const detached = await createDeviceHarness(t, { withExecution: false });
  const phone = detached.device(PHONE);
  const closed = await phone.snapshot();
  assert.equal(closed.communityPublication, undefined);
  assert.ok(closed.ghosts.every((ghost: { publishingSource?: unknown }) => !ghost.publishingSource));
  await assert.rejects(phone.prepare(), /Update Cindy on the target computer/);
  assert.deepEqual(fs.readdirSync(detached.tempDir), []);
});

test('Desktop still holding the writers keeps device publishing refused', async t => {
  const f = await createDeviceHarness(t);
  const phone = f.device(PHONE);
  f.state.drained = false;
  assert.equal((await phone.snapshot()).communityPublication, undefined);
  await assert.rejects(phone.prepare(), /Update Cindy on the target computer/);
  f.state.drained = true;
  const { preview } = await phone.prepare();
  f.state.drained = false;
  assert.equal((await phone.submit(preview.preparedId)).stage, 'failed');
  assert.equal(f.prepares(), 0, 'a Desktop that took the writers back blocks the explicit submit before any upload');
  f.state.drained = true;
  await f.tempEmpty();
});

test('an unknown commit result keeps the ledger, never resends, and a late Host exit hands the reconcile to the next real Host process', async t => {
  const f = await createDeviceHarness(t);
  const phone = f.device(PHONE);
  const stalled = Promise.withResolvers<unknown>();
  const polled = Promise.withResolvers<void>();
  f.backend.replies.set(`GET /api/plugin-contributions/operations/${OPERATION}`, stalled.promise);
  f.backend.hooks.set(`GET /api/plugin-contributions/operations/${OPERATION}`, () => polled.resolve());

  const { preview } = await phone.prepare();
  const submitting = phone.submit(preview.preparedId);
  await polled.promise;
  const pending = f.journal();
  assert.ok(pending, 'the pending commit is in the ledger before any result is known');
  assert.equal(JSON.parse(fs.readFileSync(pending, 'utf8'))[0].operationId, OPERATION);

  const exiting = f.boot.owners.retire();
  stalled.resolve({});
  await exiting;
  await submitting.catch(() => undefined);
  assert.equal(f.boot.owners.devicePublication(), null);
  await assert.rejects(phone.prepare(), /Update Cindy on the target computer/, 'a late call after Host exit finds no executor');
  assert.equal(f.commits(), 1);
  assert.equal(f.backend.uploads.length, 1);

  f.backend.replies.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);
  f.backend.hooks.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);
  f.boot.closeDb();
  await f.boot.releaseLease();
  const peerTemp = path.join(f.root, 'temp-next');
  fs.mkdirSync(peerTemp, { recursive: true });
  const next = await runPeer(f.root, {
    mode: 'reconcile-succeed',
    root: f.root, profile: f.profile, importSource: f.importSource,
    tempDir: peerTemp, backendOrigin: f.backend.origin, ownerId: f.ownerId, instanceId: f.instanceId(),
  });
  assert.equal(next.admitted, true);
  assert.notEqual(next.pid, process.pid);
  assert.equal(next.operationStatus, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  assert.equal(fs.readFileSync(pending, 'utf8'), '[]');
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sf = next.slowFs as { seed: number; positiveCount: number; maxMs: number };
    t.diagnostic(`peer-reconcile pid=${next.pid} seed=${sf.seed} positive=${sf.positiveCount} maxMs=${sf.maxMs}`);
  }
});

test('an expired phone draft is released by the Host when another device triggers the cleanup', async t => {
  const f = await createDeviceHarness(t);
  const phone = f.device(PHONE);
  const tablet = f.device(TABLET);

  const expiring = (await phone.prepare()).preview;
  assert.ok(expiring?.preparedId);
  await f.tempCount(1, 'the phone holds one prepared artifact');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  await tablet.snapshot();
  t.mock.timers.reset();
  await f.tempEmpty();
  await assert.rejects(phone.submit(expiring.preparedId), /no longer available/);
  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
});
