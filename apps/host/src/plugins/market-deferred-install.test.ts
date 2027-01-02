import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostPluginRuntime } from './runtime.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginLifecycle } from '../assembly/plugin-lifecycle-stage5.js';

import { trackPluginEngineSession } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import { createMarketSourceIdOf, SOURCE_ID_KEY_DIR } from '../../../desktop/src/main/plugin-market/sources/sourceId.js';
import { writeFetchIdentity } from '../../../desktop/src/main/plugin-market/sources/fetchIdentity.js';
import { marketCloneSlug } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { discoverMarketplace } from '../../../desktop/src/main/plugin-market/sources/discover.js';
import { customMarketPluginId, customMarketReleaseId, marketSourceKey } from '../../../desktop/src/shared/pluginMarket.js';
import type { MarketInstallAccess } from './market-install.js';
import type { GhostInstallConsentPrompt } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';

const owner = 'receiver';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const manifest = (version: string) => ({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'shared-tool', name: 'Shared tool',
  kind: 'chip', version, entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-market-defer-')));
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
  const id = 'c' + 'a'.repeat(24);
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const state = { busy: false, endpoint: "https://market.invalid", document: 1, releaseChanged: false, deferOffers: 0, marks: 0 };
  const progress: string[] = [];
  const prompt: GhostInstallConsentPrompt = Object.assign(async () => true, {
    requestOutcome: async (request: Parameters<GhostInstallConsentPrompt>[0]) => {
      assert.equal(request.allowDeferAfterEngineTurns, true);
      state.deferOffers++;
      return 'defer' as const;
    },
  });
  async function install(version: string, expectedInstalledApproval?: string) {
    const document = state.document;
    const bytes = await fs.readFile(await write(version));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const releaseId = 'c' + version[0]!.repeat(24);
    const ghostId = manifest(version).id;
    const detail = { id, ghostId, scope: 'public', namespace: null, organizationId: null, defaultInstall: false,
      currentRelease: { id: releaseId, version, manifest: manifest(version), sizeBytes: bytes.length, sha256 } };
    const access: MarketInstallAccess = {
      api: { resolve: async () => ({ results: [{ status: 'available', key: 'selected', plugin: detail }] }),
        detail: async () => state.releaseChanged ? { ...detail, currentRelease: { ...detail.currentRelease, sha256: 'f'.repeat(64) } } : detail,
        download: async () => ({ url: 'https://objects.invalid/package', expiresAt: new Date(Date.now()+60_000).toISOString(),
          pluginId: id, ghostId, releaseId, namespace: null, sizeBytes: bytes.length, sha256 }) } as unknown as MarketInstallAccess['api'],
      fetch: async () => new Response(bytes), endpoint: () => state.endpoint,
      effects: { assertDocumentCurrent() { assert.equal(state.document, document); },
        progress(event) { progress.push(event.download.phase); },
        markInstalled() { state.marks++; throw new Error('recommendation unavailable'); } },
    };
    return domain.installMarket(id, { expectedReleaseId: releaseId, expectedInstalledApproval, allowSourceReplacement: true }, prompt, access);
  }
  const first = await install('1.0.0');
  assert.equal(state.marks, 1);
  assert.ok(progress.includes('installing') && progress.includes('completed'));
  const instance = installedGhostStoragePart(first.ghost);
  cleanup.after(trackPluginEngineSession(instance, { isTurnRunning: () => state.busy }));
  const version = () => ledger.installationForPlugin({ ghostId: first.ghost.manifest.id, namespace: null })?.version;
  const update = (version: string) => install(version, ghostInstallApprovalToken(first.ghost.approval));
  return { manager, runtime, state, lease, update, version, progress, domain, prompt, instance };
}

test('only a running engine turn defers; later consent replaces the staged release and idle commits once', async t => {
  const { state, runtime, manager, update, version } = await fixture(t);
  const writes = t.mock.method(manager, 'update');
  state.busy = true;
  assert.equal((await update('2.0.0')).deferred, true);
  const last = await update('3.0.0');
  assert.equal(last.ghost.manifest.version, '1.0.0');
  assert.equal(state.deferOffers, 2);
  await runtime.marketInstalls.drain();
  assert.equal(version(), '1.0.0');
  state.busy = false;
  await Promise.all([runtime.marketInstalls.drain(), runtime.marketInstalls.drain()]);
  assert.equal(version(), '3.0.0');
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(state.marks, 1);
});

test('a late turn before stop keeps the package until the next idle notification', async t => {
  const { state, runtime, manager, update, version } = await fixture(t);
  state.busy = true;
  await update('2.0.0');
  state.busy = false;
  const original = runtime.updateLocalPackage;
  const mock = t.mock.method(runtime, 'updateLocalPackage', (...args: Parameters<typeof original>) => {
    state.busy = true;
    return original(...args);
  });
  const writes = t.mock.method(manager, 'update');
  await runtime.marketInstalls.drain();
  assert.equal(writes.mock.callCount(), 0);
  mock.mock.restore();
  state.busy = false;
  await runtime.marketInstalls.drain();
  assert.equal(version(), '2.0.0');
});

for (const reason of ['hold', 'owner', 'close', 'release', 'package'] as const) {
  test('a deferred install preserves the installed bytes after ' + reason, async t => {
    const { manager, runtime, state, lease, update, version, progress } = await fixture(t);
    state.busy = true;
    const result = await update('2.0.0');
    assert.equal(result.deferred, true);
    const manifestFile = path.join(result.ghost.dir, 'ghost.json');
    const before = await fs.readFile(manifestFile);
    const sent = progress.length;
    state.document++;
    if (reason === 'hold') lease.active = false;
    if (reason === 'owner') {
      commitVolatileAppSession('cloud', 'other', true);
      commitVolatileAppSession('cloud', owner, true);
    }
    if (reason === 'close') await runtime.close();
    if (reason === 'release') state.releaseChanged = true;
    if (reason === 'package') {
      const inspect = manager.inspect.bind(manager);
      t.mock.method(manager, 'inspect', async (...args: Parameters<typeof inspect>) => {
        await fs.writeFile(args[0], 'changed');
        return inspect(...args);
      });
    }
    state.busy = false;
    await runtime.marketInstalls.drain();
    assert.deepEqual(await fs.readFile(manifestFile), before);
    assert.equal(version(), '1.0.0');
    assert.equal(state.marks, 1);
    assert.equal(progress.length, sent);
  });
}

test('busy source replacement is refused and an idle same-source update keeps its recommendation', async t => {
  const { state, update, version } = await fixture(t);
  state.busy = true;
  state.endpoint += '/other';
  await assert.rejects(update('2.0.0'), /active work changed/);
  assert.equal(version(), '1.0.0');
  state.busy = false;
  state.endpoint = 'https://market.invalid';
  const result = await update('2.0.0');
  assert.equal(result.deferred, undefined);
  assert.equal(version(), '2.0.0');
  assert.equal(state.deferOffers, 0);
  assert.equal(state.marks, 1);
});

test('a deferred Git package rechecks its actual checkout before replacing the installed release', async t => {
  const { domain, runtime, prompt } = await fixture(t);
  const name = 'hub', ghostId = 'git-fixture', directory = runtime.root('plugin-market');
  const source = { type: 'git' as const, url: 'https://market.invalid/fixtures/repo.git', sparsePaths: [] };
  const slot = path.join(directory, 'sources', marketCloneSlug(name, source));
  const root = path.join(slot, 'versions', 'fixture'), plugin = path.join(root, 'p');
  const catalog = path.join(root, '.agents', 'plugins');
  await fs.mkdir(catalog, { recursive: true });
  await fs.mkdir(plugin);
  await fs.writeFile(path.join(catalog, 'marketplace.json'), JSON.stringify({ name, plugins: [{ name: ghostId, source: 'p' }] }));
  await fs.writeFile(path.join(slot, 'current'), 'fixture');
  const git = (...args: string[]) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  const key = createMarketSourceIdOf(path.join(directory, SOURCE_ID_KEY_DIR));
  await key.prepare!();
  const store = new MarketSourceStore(path.join(directory, 'sources.v1.json'));
  store.add({ name, source, addedAt: new Date().toISOString(), lastSyncedAt: null, lastRevision: null });
  async function install(version: string, expectedInstalledApproval?: string) {
    await fs.writeFile(path.join(plugin, 'ghost.json'), JSON.stringify({ ...manifest(version), id: ghostId }));
    await fs.writeFile(path.join(plugin, 'main.js'), version);
    git('add', '.agents', 'p'); git('commit', '-qm', version);
    const revision = git('rev-parse', 'HEAD');
    store.update(name, { lastRevision: revision });
    await writeFetchIdentity(root, { resolved: source.url, revision, sourceKey: marketSourceKey(source), sourceIdOf: key });
    const discovered = await discoverMarketplace(root);
    assert.ok(discovered.ok);
    return domain.installMarket(customMarketPluginId(name, ghostId), {
      expectedReleaseId: customMarketReleaseId(name, ghostId, version), expectedManifest: discovered.marketplace.plugins[0]!.manifest,
      expectedInstalledApproval, allowSourceReplacement: false,
    }, prompt, {} as MarketInstallAccess);
  }
  const first = await install('1.0.0');
  let busy = true;
  t.after(trackPluginEngineSession(installedGhostStoragePart(first.ghost), { isTurnRunning: () => busy }));
  const selected = await install('2.0.0', ghostInstallApprovalToken(first.ghost.approval));
  assert.equal(selected.deferred, true);
  await fs.writeFile(path.join(plugin, 'main.js'), 'uncommitted');
  busy = false;
  await runtime.marketInstalls.drain();
  assert.equal(JSON.parse(await fs.readFile(path.join(first.ghost.dir, 'ghost.json'), 'utf8')).version, '1.0.0');
});

test('a market update for a plugin that needs a Host restart is refused before asking for confirmation', async t => {
  const { runtime, manager, update, version, prompt, instance } = await fixture(t);
  const checked: string[] = [];
  t.mock.method(runtime, 'assertRestartNotRequired', (id: string) => {
    checked.push(id);
    throw Object.assign(new Error('[GHOST_RESTART_REQUIRED] Restart required'), { code: 'GHOST_RESTART_REQUIRED' });
  });
  const outcomes = prompt as { requestOutcome: NonNullable<GhostInstallConsentPrompt['requestOutcome']> };
  const prompts = t.mock.method(outcomes, 'requestOutcome');
  const writes = t.mock.method(manager, 'update');
  await assert.rejects(update('2.0.0'), /GHOST_RESTART_REQUIRED/);
  assert.deepEqual(checked, [instance]);
  assert.equal(prompts.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(version(), '1.0.0');
});
