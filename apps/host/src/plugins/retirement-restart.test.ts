import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { commitVolatileAppSession, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { obtainGhostInstallConsent } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.ts';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.ts';
import { ghostInstallApprovalToken, type DesktopInstalledGhost, type InstalledGhost } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostPhysicalRelId, installedGhostStoragePart, LOCAL_PLUGIN_NAMESPACE } from '../../../desktop/src/shared/pluginIdentity.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostPluginLifecycle } from '../assembly/plugin-lifecycle-stage5.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { prepareHostPluginAssets } from './assets.mjs';
import { listGhostRoster } from './roster-changed.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { webRoster } from './web-roster.ts';

const bounded = { timeout: 20_000 };
const silentLog = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLog; } };
const RESTART_REQUIRED = /GHOST_RESTART_REQUIRED/;

const worker = String.raw`
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'ok' }) + '\n');
  });
`;

const manifest = (version: string) => ({
  schemaVersion: 3, minCindyVersion: '0.1.61', id: 'stuck-fixture', name: 'Stuck fixture', kind: 'chip', version,
  entry: 'main.js', tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
  node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' },
});

async function runningPlugin(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-restart-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: LOCAL_DATA_OWNER_ID });
  cleanup.after(() => manager.disposeNotificationIndex());
  const assets = await prepareHostPluginAssets();
  cleanup.after(() => assets.close());
  let packages = 0;
  const writePackage = (version: string) => writeTestCindyPackage(path.join(profile, `stuck-${++packages}.cindy`),
    manifest(version), { 'main.js': '', 'worker.cjs': worker });
  const pushes: DesktopInstalledGhost[][] = [];
  const files = new GhostGrantConfirmBridge({ broadcast() {} });
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: LOCAL_DATA_OWNER_ID, manager, assets, log: silentLog as never,
    credentials: { read: () => null, write: () => {}, remove: () => true },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations: files.invalidate.bind(files), requestFileConfirmation: files.request.bind(files),
    hasPendingFileConfirmation: files.hasPendingForGhost.bind(files),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: (channel: string, payload: { ghosts: DesktopInstalledGhost[] }) => {
      if (channel === 'ghosts:changed') pushes.push(payload.ghosts);
    },
    scheduleDeferredRestartCheck: () => () => {},
  } as never);
  const shutdown = { stuck: false };
  cleanup.after(() => runtime.close().then(() => assert.equal(shutdown.stuck, false), error => {
    assert.equal(shutdown.stuck, true);
    assert.match(String((error as AggregateError).errors?.[0]?.message), /PLUGIN_ACCOUNT_RETIREMENT_FAILED/);
  }));
  const installed = await manager.install(await writePackage('1.0.0'), { namespace: LOCAL_PLUGIN_NAMESPACE, uiCapabilityApproved: true });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  await runtime.reconcile();
  const current = () => manager.findInstalledInstance(id) as InstalledGhost;
  await runtime.node.startResident(current());
  assert.equal(runtime.node.isRunningInstall(current()), true);
  const roster = () => listGhostRoster({ current: () => true, list: () => runtime.list() }) as Promise<DesktopInstalledGhost[]>;
  return { profile, manager, runtime, id, current, pushes, roster, writePackage, shutdown };
}

async function stuckPlugin(t: TestContext) {
  const f = await runningPlugin(t);
  const stopAndWait = f.runtime.node.stopAndWait;
  t.mock.method(f.runtime.node, 'stopAndWait', async () => {
    f.runtime.node.stopAndWait = stopAndWait;
    f.shutdown.stuck = true;
    throw new Error('synthetic worker did not exit');
  });
  return f;
}

test('a plugin that could not be shut down asks for a Host restart and blocks later switches', bounded, async t => {
  const f = await stuckPlugin(t);
  await assert.rejects(f.runtime.setEnabled(f.id, false), RESTART_REQUIRED);
  assert.equal(f.pushes.at(-1)?.find(ghost => installedGhostStoragePart(ghost) === f.id)?.restartRequired, true);
  const listed = (await f.roster()).find(ghost => installedGhostStoragePart(ghost) === f.id);
  assert.equal(listed?.restartRequired, true);
  assert.equal(listed?.enabled, true);
  assert.equal((webRoster(await f.roster()) as DesktopInstalledGhost[])
    .find(ghost => installedGhostStoragePart(ghost) === f.id)?.restartRequired, undefined);

  await assert.rejects(f.runtime.setEnabled(f.id, false), RESTART_REQUIRED);
  await assert.rejects(f.runtime.setEnabled(f.id, true), RESTART_REQUIRED);
  await assert.rejects(f.runtime.reload(f.id), RESTART_REQUIRED);
  assert.equal(f.current().enabled, true);
});

test('a package update for a plugin that needs a Host restart is refused before asking for confirmation', bounded, async t => {
  const f = await stuckPlugin(t);
  await assert.rejects(f.runtime.setEnabled(f.id, false), RESTART_REQUIRED);
  const lifecycle = createHostPluginLifecycle({ runtime: f.runtime, log: silentLog as never, seedRoots: () => [],
    provisionIdentity: () => null, packaged: true, admission: () => ({ profile: f.profile, assertCurrent() {} }) });
  const existing = f.current();
  const file = await f.writePackage('1.0.1');
  const inspected = await f.manager.inspect(file);
  assert.ok(!('rejection' in inspected));
  let prompts = 0;
  await assert.rejects(lifecycle.update(file, { expectedInstalledInstanceId: f.id, expectedPackageSha256: inspected.packageSha256,
    expectedInstalledApproval: ghostInstallApprovalToken(existing.approval), alwaysConfirm: true }, async () => {
    prompts += 1;
    return true;
  }), RESTART_REQUIRED);
  assert.equal(prompts, 0);
  assert.equal(f.current().manifest.version, '1.0.0');
});

test('a plugin that could not be shut down refuses a package update until the Host restarts', bounded, async t => {
  const f = await stuckPlugin(t);
  await assert.rejects(f.runtime.setEnabled(f.id, false), RESTART_REQUIRED);
  const existing = f.current();
  const file = await f.writePackage('1.0.1');
  const inspected = await f.manager.inspect(file);
  assert.ok(!('rejection' in inspected));
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'local-file',
    force: true, prompt: async () => true }, existing, inspected.manifest, inspected.packageSha256);
  await assert.rejects(f.runtime.updateLocalPackage(file, existing, inspected, decision, () => {}), RESTART_REQUIRED);
  assert.equal(f.current().manifest.version, '1.0.0');
});

test('an update whose shutdown fails reports the Host restart instead of the worker error', bounded, async t => {
  const f = await stuckPlugin(t);
  const existing = f.current();
  const file = await f.writePackage('1.0.1');
  const inspected = await f.manager.inspect(file);
  assert.ok(!('rejection' in inspected));
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'local-file',
    force: true, prompt: async () => true }, existing, inspected.manifest, inspected.packageSha256);
  await assert.rejects(f.runtime.updateLocalPackage(file, existing, inspected, decision, () => {}), RESTART_REQUIRED);
  assert.equal(f.current().manifest.version, '1.0.0');
  assert.equal((await f.roster()).find(ghost => installedGhostStoragePart(ghost) === f.id)?.restartRequired, true);
});

test('a plugin that stops cleanly while a background reconcile is also stopping it is not marked for restart', bounded, async t => {
  const f = await runningPlugin(t);
  const stopAndWait = f.runtime.node.stopAndWait;
  let reconcileStopping!: () => void;
  const reconcileStopped = new Promise<void>(resolve => { reconcileStopping = resolve; });
  let letWorkerExit!: () => void;
  const workerMayExit = new Promise<void>(resolve => { letWorkerExit = resolve; });
  t.mock.method(f.runtime.node, 'stopAndWait', async (...args: Parameters<typeof stopAndWait>) => {
    f.runtime.node.stopAndWait = stopAndWait;
    reconcileStopping();
    await workerMayExit;
    return stopAndWait.apply(f.runtime.node, args);
  });
  assert.deepEqual(await f.manager.setEnabled(installedGhostPhysicalRelId(f.current()), false), { ok: true });
  const reconciling = f.runtime.reconcile();
  await reconcileStopped;
  const disabling = f.runtime.setEnabled(f.id, false);
  await new Promise(resolve => setImmediate(resolve));
  letWorkerExit();

  const settled = await Promise.allSettled([reconciling, disabling]);
  assert.deepEqual(settled.map(result => result.status === 'rejected' ? String(result.reason) : result.status), ['fulfilled', 'fulfilled']);
  assert.equal(f.runtime.node.isRunningInstall(f.current()), false);
  assert.equal(f.pushes.some(ghosts => ghosts.find(ghost => installedGhostStoragePart(ghost) === f.id)?.restartRequired), false);
  assert.equal((await f.roster()).find(ghost => installedGhostStoragePart(ghost) === f.id)?.restartRequired, undefined);

  await f.runtime.setEnabled(f.id, true);
  assert.equal(f.current().enabled, true);
});

test('a plugin being turned off cannot be started again before the change is saved', bounded, async t => {
  const f = await runningPlugin(t);
  const setEnabled = f.manager.setEnabled;
  let persisting!: () => void;
  const persistStarted = new Promise<void>(resolve => { persisting = resolve; });
  let allowPersist!: () => void;
  const persistAllowed = new Promise<void>(resolve => { allowPersist = resolve; });
  t.mock.method(f.manager, 'setEnabled', async (...args: Parameters<typeof setEnabled>) => {
    persisting();
    await persistAllowed;
    return setEnabled.apply(f.manager, args);
  });
  const disabling = f.runtime.setEnabled(f.id, false);
  await persistStarted;
  assert.equal(f.runtime.node.isRunningInstall(f.current()), false);

  await Promise.resolve(f.runtime.node.startResident(f.current())).catch(() => undefined);
  assert.equal(f.runtime.node.isRunningInstall(f.current()), false);

  allowPersist();
  await disabling;
  assert.equal(f.current().enabled, false);
});
