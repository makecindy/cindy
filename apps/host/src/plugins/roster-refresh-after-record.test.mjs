import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { buildPeerAttachmentRef } from '@cindy/device-link';

import { beginAppSessionBoundary, commitVolatileAppSession, isAppSessionBoundaryPending, LOCAL_DATA_OWNER_ID, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { readGhostRecommendationEntries, recordGhostAdded } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.ts';
import { installApprovedGhostPackage } from '../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.ts';
import { obtainGhostInstallConsent } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.ts';
import { sortInstalledForDisplay } from '../../../desktop/src/renderer/features/plugin/lib/ghostPluginViewModel.ts';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart, LOCAL_PLUGIN_NAMESPACE } from '../../../desktop/src/shared/pluginIdentity.ts';
import { createPluginCompletion } from '../agent/wave4/plugin43/lifecycle.ts';
import { createHostPluginLifecycle } from '../assembly/plugin-lifecycle-stage5.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostRemotePluginManagement } from './remote-management.ts';
import { projectGhostRoster } from './roster-changed.ts';
import { createHostPluginRuntime } from './runtime.ts';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');
const EARLIER = 1_700_000_000_000;
const LATER = EARLIER + 60_000;
const UPDATED = LATER + 60_000;
const approve = (existing, inspected) => obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'local-file',
  force: Boolean(existing), prompt: async () => true }, existing, inspected.manifest, inspected.packageSha256);
const consentFor = async inspected => ({ decision: await approve(undefined, inspected), manifest: inspected.manifest });
const fail = rejection => { throw new Error(JSON.stringify(rejection)); };
const open = { check() {}, deliver() {} };

async function writeArchive(dir, id, name, version = '1.0.0') {
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({ schemaVersion: 3, minCindyVersion: '0.1.61', id, name, kind: 'chip', version, entry: 'main.js',
    tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }] }));
  zip.file('main.js', 'cindy.onHostMessage(async () => {});');
  const archive = path.join(dir, `${id}-${version}.cindy`);
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  return archive;
}

function activity(ghosts) {
  return Object.fromEntries(ghosts.map(ghost => [ghost.manifest.id, [ghost.installedAt, ghost.updatedAt]]));
}

async function installLocal(manager, file) {
  const inspected = await manager.inspect(file);
  return installApprovedGhostPackage(manager, file, {
    ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: false,
    expectedPackageSha256: inspected.packageSha256, consent: await consentFor(inspected),
  }, { reject: fail, committed: ghost => recordGhostAdded(installedGhostStoragePart(ghost)) });
}

async function client(t, { failRosterPublish = false } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'roster-refresh-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const pushes = [];
  const refreshes = [];
  const recommendations = [];
  const warnings = [];
  const log = { trace() {}, debug() {}, info() {}, warn(message) { warnings.push(message); }, error() {}, fatal() {}, child() { return this; } };
  let held = false;
  let ready = false;
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: LOCAL_DATA_OWNER_ID,
    onChanged: ghosts => {
      if (!ready || isAppSessionBoundaryPending() || held) return;
      pushes.push(projectGhostRoster(ghosts));
    } });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: LOCAL_DATA_OWNER_ID, manager,
    assets: { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} },
    log, isProfileHeld: () => held,
    credentials: { read: () => null, write() {}, remove() {} },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: (channel, payload) => {
      if (channel === 'ghosts:recommendations-changed') recommendations.push(payload);
      if (channel !== 'ghosts:changed') return;
      if (failRosterPublish) throw new Error('synthetic publish failure');
      refreshes.push(payload.ghosts);
      pushes.push(payload.ghosts);
    },
  });
  cleanup.after(() => runtime.close());
  const clock = t.mock.method(Date, 'now', () => EARLIER);
  const card = await installLocal(manager, await writeArchive(profile, 'cmp-card', 'Alpha Card Fixture'));
  clock.mock.restore();
  ready = true;
  return {
    profile, manager, runtime, pushes, refreshes, recommendations, warnings, log, cardId: installedGhostStoragePart(card),
    clock: at => t.mock.method(Date, 'now', () => at), hold: () => { held = true; },
    activity: () => activity(pushes.at(-1)),
  };
}

function remote(t, c, archive) {
  const management = createHostRemotePluginManagement({
    runtime: c.runtime, capture: () => () => true, captureLink: () => () => true, captureReceipt: () => () => true,
    takePackage: async (_peer, _ref, destination) => { await fs.copyFile(archive, destination); },
  });
  t.after(() => management.invalidate());
  const invoke = async (actionId, input, target) => (await management.provider.invoke({ controllerDeviceId: 'peer' }, {
    collectionId: 'plugins', actionId, client: { protocolVersion: 1, primitives: ['action'] },
    ...(target ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: target } } : {}), input,
  })).result;
  return async (target, approval) => {
    const bytes = await fs.readFile(archive);
    const attachment = buildPeerAttachmentRef({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      mimeType: 'application/octet-stream', ticket: randomUUID() });
    const operationId = randomUUID();
    await invoke('management:begin', { operationId, kind: 'install-file', attachment,
      ...(target ? { expectedInstalledApproval: approval } : {}) }, target);
    let receipt;
    for (let turn = 0; turn < 2_000; turn++) {
      receipt = await invoke('management:operation', { operationId });
      if (receipt.phase !== 'running') break;
      await nextTurn();
    }
    assert.equal(receipt.phase, 'confirmation', JSON.stringify(receipt));
    await invoke('management:answer', { operationId, requestId: receipt.consent.requestId, confirmed: true });
    await management.drain();
    return invoke('management:operation', { operationId });
  };
}

test('the running plugin runtime supplies reconnect suggestions until it closes', async t => {
  const c = await client(t);
  const asked = t.mock.method(c.runtime.authorization.oauth, 'reconnectSuggestion', () => ({ sourcePluginName: 'Source' }));
  const suggestions = () => projectGhostRoster(c.manager.list()).map(ghost => ghost.oauthReauthorizationSuggested);
  assert.deepEqual(suggestions(), [{ sourcePluginName: 'Source' }]);
  assert.equal(asked.mock.calls[0].arguments[0], c.cardId);
  await c.runtime.close();
  assert.deepEqual(suggestions(), [undefined]);
  assert.equal(asked.mock.callCount(), 1);
});

test('a remote file install refreshes the visible list after the addition time is recorded', async t => {
  const c = await client(t);
  const install = remote(t, c, await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe'));
  const clock = c.clock(LATER);
  const receipt = await install();
  clock.mock.restore();
  assert.equal(receipt.phase, 'succeeded', JSON.stringify(receipt));
  assert.deepEqual(c.activity(), { 'cmp-card': [EARLIER, undefined], 'cmp-probe': [LATER, undefined] });
  assert.equal(c.refreshes.length, 1);
});

test('a remote file update refreshes the visible list after the update time is recorded', async t => {
  const c = await client(t);
  const probeClock = c.clock(LATER);
  await installLocal(c.manager, await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe'));
  probeClock.mock.restore();
  const existing = c.runtime.getGhost(c.cardId);
  assert.equal(existing.enabled, false);
  const update = remote(t, c, await writeArchive(c.profile, 'cmp-card', 'Alpha Card Fixture', '1.0.1'));
  const clock = c.clock(UPDATED);
  const receipt = await update(c.cardId, ghostInstallApprovalToken(existing.approval));
  clock.mock.restore();
  assert.equal(receipt.phase, 'succeeded', JSON.stringify(receipt));
  assert.equal(c.runtime.getGhost(c.cardId).manifest.version, '1.0.1');
  assert.deepEqual(c.activity(), { 'cmp-card': [EARLIER, UPDATED], 'cmp-probe': [LATER, undefined] });
  assert.equal(c.refreshes.length, 1);
});

test('a Host package install completion refreshes the visible list after the addition time is recorded', async t => {
  const c = await client(t);
  const completion = createPluginCompletion(c.runtime, c.log);
  const file = await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe');
  const inspected = await c.manager.inspect(file);
  let now = LATER;
  const clock = t.mock.method(Date, 'now', () => now++);
  await installApprovedGhostPackage(c.manager, file, {
    ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: false, notify: false,
    expectedPackageSha256: inspected.packageSha256, consent: await consentFor(inspected),
  }, { reject: fail, committed: async (installed, before) => { await completion.finish(open, installed, !before, true); } });
  clock.mock.restore();
  assert.equal(c.refreshes.length, 1);
  const newest = c.refreshes[0].find(ghost => ghost.manifest.id === 'cmp-probe');
  const history = readGhostRecommendationEntries().find(entry => entry.id === installedGhostStoragePart(newest));
  assert.ok(history.installedAt > history.addedAt);
  assert.equal(newest.installedAt, history.installedAt);
  assert.deepEqual(c.activity(), { 'cmp-card': [EARLIER, undefined], 'cmp-probe': [history.installedAt, undefined] });
});

test('a failed addition record keeps the remote install and sends no extra list', async t => {
  const c = await client(t);
  const store = ownerScopedUserDataPath('ghost-recommendations.json');
  const entries = await fs.readFile(store, 'utf8');
  await fs.rm(store);
  await fs.mkdir(store);
  const install = remote(t, c, await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe'));
  const receipt = await install();
  assert.equal(receipt.phase, 'succeeded', JSON.stringify(receipt));
  assert.ok(c.runtime.getGhost(installedGhostStoragePart(c.manager.list().find(ghost => ghost.manifest.id === 'cmp-probe'))));
  assert.equal(c.refreshes.length, 0);
  await fs.rm(store, { recursive: true });
  await fs.writeFile(store, entries);
});

async function forge(c, version = '1.0.0', isCurrent) {
  const file = await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe', version);
  const inspected = await c.manager.inspect(file);
  return c.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(file, {
    ghostId: inspected.manifest.id, packageSha256: inspected.packageSha256,
    mutationOwner: c.runtime.captureMutationOwner(), consentPrompt: async () => true, isCurrent,
  });
}

test('Forge refreshes the visible list once after each install and update record', async t => {
  const c = await client(t);
  const clock = c.clock(LATER);
  const installed = await forge(c);
  clock.mock.restore();
  assert.equal(installed.action, 'installed');
  assert.deepEqual(c.activity(), { 'cmp-card': [EARLIER, undefined], 'cmp-probe': [LATER, undefined] });
  const visible = c.pushes.at(-1).map(({ manifest, installedAt, updatedAt }) =>
    ({ id: manifest.id, name: manifest.name, installedAt, updatedAt }));
  assert.deepEqual(sortInstalledForDisplay(visible).map(item => item.id), ['cmp-probe', 'cmp-card']);
  assert.equal(c.refreshes.length, 1);
  assert.equal(c.recommendations.length, 1);

  const updatedClock = c.clock(UPDATED);
  const updated = await forge(c, '1.0.1');
  updatedClock.mock.restore();
  assert.equal(updated.action, 'updated');
  assert.equal(installedGhostStoragePart(updated.ghost), installedGhostStoragePart(installed.ghost));
  assert.deepEqual(c.activity(), { 'cmp-card': [EARLIER, undefined], 'cmp-probe': [LATER, UPDATED] });
  assert.equal(c.refreshes.length, 2);
});

test('a failed Forge history write keeps the install and recommendation notification without a refresh', async t => {
  const c = await client(t);
  const store = ownerScopedUserDataPath('ghost-recommendations.json');
  await fs.rm(store);
  await fs.mkdir(store);
  const result = await forge(c);
  assert.equal(result.action, 'installed');
  assert.ok(c.runtime.getGhost(installedGhostStoragePart(result.ghost)));
  assert.ok(c.warnings.includes('ghost recommendation install history unavailable'));
  assert.equal(c.recommendations.length, 1);
  assert.equal(c.refreshes.length, 0);
});

for (const interruption of ['account switch', 'profile hold', 'task revocation']) {
  test(`Forge skips the refresh after a post-commit ${interruption}`, async t => {
    const c = await client(t);
    const install = c.manager.install.bind(c.manager);
    let current = true;
    t.mock.method(c.manager, 'install', async (...args) => {
      const result = await install(...args);
      if (interruption === 'account switch') t.after(beginAppSessionBoundary());
      if (interruption === 'profile hold') c.hold();
      if (interruption === 'task revocation') current = false;
      return result;
    });
    assert.equal((await forge(c, '1.0.0', () => current)).action, 'installed');
    assert.equal(c.pushes.length, 1);
    assert.equal(c.refreshes.length, 0);
  });
}

const rosterWarning = 'plugin roster refresh failed after history write';

test('a failed Forge roster push keeps the install time and recommendation notification', async t => {
  const c = await client(t, { failRosterPublish: true });
  const clock = c.clock(LATER);
  const result = await forge(c);
  clock.mock.restore();
  assert.equal(result.action, 'installed');
  const id = installedGhostStoragePart(result.ghost);
  assert.equal(readGhostRecommendationEntries().find(entry => entry.id === id).installedAt, LATER);
  assert.equal(c.recommendations.length, 1);
  assert.deepEqual(c.warnings, [rosterWarning]);
});

test('a failed list refresh keeps the recorded update and warns without exposing the error', async t => {
  const c = await client(t, { failRosterPublish: true });
  const existing = c.runtime.getGhost(c.cardId);
  const file = await writeArchive(c.profile, 'cmp-card', 'Alpha Card Fixture', '1.0.1');
  const inspected = await c.manager.inspect(file);
  const decision = await approve(existing, inspected);
  const clock = c.clock(UPDATED);
  const updated = await c.runtime.updateLocalPackage(file, existing, inspected, decision, () => {});
  clock.mock.restore();
  assert.equal(updated.manifest.version, '1.0.1');
  assert.equal(readGhostRecommendationEntries().find(entry => entry.id === c.cardId).updatedAt, UPDATED);
  assert.deepEqual(c.warnings, [rosterWarning]);
});

test('roster scan failures warn once per minute without throttling refresh attempts', async t => {
  const c = await client(t);
  let now = UPDATED;
  const clock = t.mock.method(Date, 'now', () => now);
  const warn = t.mock.method(c.log, 'warn');
  const scan = t.mock.method(c.manager, 'list', () => { throw new Error('private fixture path'); });
  c.runtime.refreshRoster(() => {});
  now += 59_999;
  c.runtime.refreshRoster(() => {});
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[rosterWarning]]);
  now += 1;
  c.runtime.refreshRoster(() => {});
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[rosterWarning], [rosterWarning]]);
  assert.equal(scan.mock.callCount(), 3);
  scan.mock.restore();
  c.runtime.refreshRoster(() => {});
  clock.mock.restore();
  assert.equal(c.refreshes.length, 1);
});

test('a revoked refresh is silent and does not consume the next warning', async t => {
  const c = await client(t, { failRosterPublish: true });
  c.runtime.refreshRoster(() => { throw new Error('caller revoked'); });
  assert.deepEqual(c.warnings, []);
  c.runtime.refreshRoster(() => {});
  assert.deepEqual(c.warnings, [rosterWarning]);
});

test('an update whose caller lost access after commit sends no timed list', async t => {
  const c = await client(t);
  const existing = c.runtime.getGhost(c.cardId);
  const file = await writeArchive(c.profile, 'cmp-card', 'Alpha Card Fixture', '1.0.1');
  const inspected = await c.manager.inspect(file);
  const decision = await approve(existing, inspected);
  let revoked = false;
  const update = c.manager.update.bind(c.manager);
  t.mock.method(c.manager, 'update', async (...args) => { const result = await update(...args); revoked = true; return result; });
  const updated = await c.runtime.updateLocalPackage(file, existing, inspected, decision, () => {
    if (revoked) throw new Error('synthetic caller revoked');
  });
  assert.equal(updated.manifest.version, '1.0.1');
  assert.equal(c.refreshes.length, 0);
  assert.deepEqual(c.warnings, []);
});

test('an automation keeps waiting for its check plugin until the update is in place', async t => {
  const c = await client(t);
  const ready = () => c.runtime.controlPointReadiness(c.cardId);
  await c.runtime.setEnabled(c.cardId, true);
  const existing = c.runtime.getGhost(c.cardId);
  const file = await writeArchive(c.profile, 'cmp-card', 'Alpha Card Fixture', '1.0.1');
  const inspected = await c.manager.inspect(file);
  const decision = await approve(existing, inspected);
  const update = c.manager.update.bind(c.manager);
  const during = [];
  const note = () => during.push([c.manager.findInstalledInstance(c.cardId)?.approval.state, ready()]);
  t.mock.method(c.manager, 'update', async (archive, options) => update(archive, { ...options,
    beforePackageCommit: () => { note(); return options.beforePackageCommit(); },
    onPackagePlaced: (...placed) => { note(); return options.onPackagePlaced?.(...placed); } }));
  assert.equal(ready().isCurrent(), true);
  await c.runtime.updateLocalPackage(file, existing, inspected, decision, () => {});
  assert.deepEqual(during, [['invalid', null], ['approved', null]]);
  assert.equal(ready().isCurrent(), true);
});

test('a profile hold raised while an update commits sends no timed list', async t => {
  const c = await client(t);
  const existing = c.runtime.getGhost(c.cardId);
  const file = await writeArchive(c.profile, 'cmp-card', 'Alpha Card Fixture', '1.0.1');
  const inspected = await c.manager.inspect(file);
  const decision = await approve(existing, inspected);
  const update = c.manager.update.bind(c.manager);
  t.mock.method(c.manager, 'update', async (...args) => { const result = await update(...args); c.hold(); return result; });
  const updated = await c.runtime.updateLocalPackage(file, existing, inspected, decision, () => {});
  assert.equal(updated.manifest.version, '1.0.1');
  assert.equal(c.refreshes.length, 0);
});

test('a hold raised by the install notification records nothing and sends no timed list', async t => {
  const c = await client(t);
  const completion = createPluginCompletion(c.runtime, c.log);
  const file = await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe');
  const inspected = await c.manager.inspect(file);
  const before = c.pushes.length;
  const scope = { check() { if (c.pushes.length > before) throw new Error('synthetic hold'); }, deliver() {} };
  let id;
  await installApprovedGhostPackage(c.manager, file, {
    ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: false, notify: false,
    expectedPackageSha256: inspected.packageSha256, consent: await consentFor(inspected),
  }, { reject: fail, committed: async (installed, b) => { id = installedGhostStoragePart(installed); await completion.finish(scope, installed, !b, true); } });
  assert.equal(readGhostRecommendationEntries().some(entry => entry.id === id), false);
  assert.equal(c.refreshes.length, 0);
});

test('an account switch during install completion sends no list to the next account', async t => {
  const c = await client(t);
  const completion = createPluginCompletion(c.runtime, c.log);
  const file = await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe');
  const inspected = await c.manager.inspect(file);
  let release;
  t.after(() => release?.());
  await installApprovedGhostPackage(c.manager, file, {
    ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: false, notify: false,
    expectedPackageSha256: inspected.packageSha256, consent: await consentFor(inspected),
  }, { reject: fail, committed: async (installed, b) => { release = beginAppSessionBoundary(); await completion.finish(open, installed, !b, false); } });
  assert.equal(c.refreshes.length, 0);
});

test('a failed addition record in install completion sends no extra list', async t => {
  const c = await client(t);
  const completion = createPluginCompletion(c.runtime, c.log);
  const store = ownerScopedUserDataPath('ghost-recommendations.json');
  const entries = await fs.readFile(store, 'utf8');
  await fs.rm(store);
  await fs.mkdir(store);
  const file = await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe');
  const inspected = await c.manager.inspect(file);
  const installed = await installApprovedGhostPackage(c.manager, file, {
    ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: false, notify: false,
    expectedPackageSha256: inspected.packageSha256, consent: await consentFor(inspected),
  }, { reject: fail, committed: async (ghost, before) => { await completion.finish(open, ghost, !before, true, false); } });
  assert.ok(c.runtime.getGhost(installedGhostStoragePart(installed)));
  assert.ok(c.warnings.includes('Plugin addition history unavailable after commit'));
  assert.equal(c.refreshes.length, 0);
  await fs.rm(store, { recursive: true });
  await fs.writeFile(store, entries);
});

test('a hold raised right after the addition is recorded sends no timed list', async t => {
  const c = await client(t);
  const completion = createPluginCompletion(c.runtime, c.log);
  const file = await writeArchive(c.profile, 'cmp-probe', 'Zeta Skill Probe');
  const inspected = await c.manager.inspect(file);
  let id;
  const scope = { check() { if (readGhostRecommendationEntries().some(entry => entry.id === id)) throw new Error('synthetic hold'); }, deliver() {} };
  await installApprovedGhostPackage(c.manager, file, {
    ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: false, notify: false,
    expectedPackageSha256: inspected.packageSha256, consent: await consentFor(inspected),
  }, { reject: fail, committed: async (installed, b) => { id = installedGhostStoragePart(installed); await completion.finish(scope, installed, !b, true); } });
  assert.equal(readGhostRecommendationEntries().some(entry => entry.id === id), true);
  assert.equal(c.refreshes.length, 0);
});

const marketResourceId = 'c' + 'a'.repeat(24);
const marketReleaseId = version => 'c' + (version === '1.0.1' ? '2' : '1').repeat(24);
const marketServerRoot = 'https://plugins.invalid';

async function marketAccess(c, ghostId, name, version) {
  const archive = await writeArchive(c.profile, ghostId, name, version);
  const bytes = await fs.readFile(archive);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: ghostId, name, kind: 'chip', version, entry: 'main.js',
    tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }] };
  const releaseId = marketReleaseId(version);
  const detail = {
    id: marketResourceId, ghostId, scope: 'public', publisherKind: 'personal', namespace: null, organizationId: null,
    defaultInstall: false, name, description: null, author: null,
    currentRelease: { id: releaseId, version, sha256, sizeBytes: bytes.length, publishedAt: '2026-07-23T00:00:00.000Z', manifest },
  };
  return {
    releaseId, detail,
    access: {
      api: {
        resolve: async () => ({ results: [{ status: 'available', key: 'selected', plugin: detail }] }),
        detail: async () => detail,
        download: async () => ({ url: 'https://objects.invalid/package', expiresAt: new Date(Date.now() + 60_000).toISOString(),
          pluginId: marketResourceId, ghostId, releaseId, namespace: null, sizeBytes: bytes.length, sha256 }),
      },
      fetch: async () => new Response(bytes), endpoint: () => marketServerRoot,
      effects: { assertDocumentCurrent() {}, progress() {}, markInstalled() {} },
    },
  };
}

test('a market plugin update refreshes the visible list after the update time is recorded', async t => {
  const c = await client(t);
  const lease = { profile: realpathSync.native(c.profile), assertCurrent() {} };
  const lifecycle = createHostPluginLifecycle({ runtime: c.runtime, log: c.log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => lease });
  const v1 = await marketAccess(c, 'cmp-market', 'Market Fixture', '1.0.0');
  const clock = c.clock(LATER);
  await lifecycle.installMarket(marketResourceId, { expectedReleaseId: v1.releaseId, allowSourceReplacement: false }, async () => true, v1.access);
  clock.mock.restore();
  assert.equal(c.refreshes.length, 1);
  const installed = c.runtime.getGhost(installedGhostStoragePart(c.manager.list().find(ghost => ghost.manifest.id === 'cmp-market')));
  assert.equal(installed.manifest.version, '1.0.0');
  const v2 = await marketAccess(c, 'cmp-market', 'Market Fixture', '1.0.1');
  const marketUpdated = 1_900_000_000_000;
  const updatedClock = c.clock(marketUpdated);
  await lifecycle.installMarket(marketResourceId, { expectedReleaseId: v2.releaseId,
    expectedInstalledApproval: ghostInstallApprovalToken(installed.approval), allowSourceReplacement: false }, async () => true, v2.access);
  updatedClock.mock.restore();
  const updated = c.runtime.getGhost(installedGhostStoragePart(installed));
  assert.equal(updated.manifest.version, '1.0.1');
  assert.equal(readGhostRecommendationEntries().find(entry => entry.id === installedGhostStoragePart(updated)).updatedAt, marketUpdated);
  assert.equal(c.refreshes.length, 2);
  assert.equal(c.activity()['cmp-market'][1], marketUpdated);
});
