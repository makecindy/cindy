import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { MarketSourceStore } from '../../../../desktop/src/main/plugin-market/sources/store.js';
import type { SetupWriter } from '../../../../desktop/src/main/setup-migration/setupExecutionCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostPluginLifecycle } from '../../assembly/plugin-lifecycle-stage5.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import type { MarketInstallAccess } from '../../plugins/market-install.js';
import { createHostPluginRuntime } from '../../plugins/runtime.js';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createSetupPluginWriter, type SetupPluginPorts } from './setupPluginsCore.js';

const owner = 'receiver';
const pluginId = 'c' + 'a'.repeat(24);
const releaseId = 'c' + '1'.repeat(24);
const sourceUrl = 'https://fixture.invalid/team/source.git';
const source = { name: 'sample-market', url: sourceUrl, ref: null, sparsePaths: [] };
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'shared-tool', name: 'Shared tool',
  kind: 'chip', version: '1.0.0', entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] };

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-plugins-')));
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
  const state = { current: true, lease: true, prompts: 0, checks: 0, retireAfter: 0, onCheck() {}, onPrompt() {}, onFetch() {} };
  const domain = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => ({ profile, assertCurrent() { assert.ok(state.lease, 'lease revoked'); } }) });
  const marketDir = runtime.root('plugin-market');
  const sources = () => new MarketSourceStore(path.join(marketDir, 'sources.v1.json')).list().map(item => item.name);
  const ledger = () => new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'))
    .installationForPlugin({ ghostId: manifest.id, namespace: null });
  const bytes = await fs.readFile(await writeTestCindyPackage(path.join(profile, 'shared.cindy'), manifest, { 'main.js': '' }));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const detail = { id: pluginId, ghostId: manifest.id, scope: 'public', namespace: null, organizationId: null, defaultInstall: false,
    currentRelease: { id: releaseId, version: manifest.version, manifest, sizeBytes: bytes.length, sha256 } };
  const access: MarketInstallAccess = {
    api: { resolve: async () => ({ results: [{ status: 'available', key: 'selected', plugin: detail }] }),
      detail: async () => detail,
      download: async () => ({ url: 'https://objects.invalid/package', expiresAt: new Date(Date.now() + 60_000).toISOString(),
        pluginId, ghostId: manifest.id, releaseId, namespace: null, sizeBytes: bytes.length, sha256 }) } as unknown as MarketInstallAccess['api'],
    fetch: async () => { state.onFetch(); return new Response(bytes); },
    endpoint: () => 'https://market.invalid',
  };
  const ports: SetupPluginPorts = {
    sourceNames: async () => sources(),
    addSource: (input, check) => domain.addSource(input, check),
    detail: async id => ({ releaseId: (await access.api.detail(id)).currentRelease!.id, manifest: manifest as never }),
    install: (id, selection, prompt, check) => domain.installMarket(id, selection, prompt, { ...access, assertWritable: check }),
    roster: () => manager.listReadOnly(),
    setEnabled: (id, enabled, approval, check) => runtime.setEnabled(id, enabled, approval, check),
  };
  const check = () => {
    state.checks++;
    state.onCheck();
    if (state.retireAfter && state.checks > state.retireAfter) state.current = false;
    if (!state.current) throwIpcError('PRECONDITION_FAILED', 'Setup execution retired');
  };
  const prompt: GhostInstallConsentPrompt = async () => { state.prompts++; state.onPrompt(); return true; };
  const writer = createSetupPluginWriter(ports, check);
  const install = () => writer.installPlugin(pluginId, { expectedReleaseId: releaseId }, prompt);
  return { profile, manager, state, writer, sources, ledger, install, ports, check };
}

async function gitSource(t: TestContext, profile: string) {
  const repo = path.join(profile, 'repo');
  await fs.mkdir(path.join(repo, '.claude-plugin'), { recursive: true });
  await fs.writeFile(path.join(repo, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: source.name, plugins: [] }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'source fixture');
  const config = path.join(profile, 'gitconfig');
  git('config', '--file', config, 'url.' + repo + '.insteadOf', sourceUrl);
  const previous = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL };
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('source device marketplace is added to the Host owner market and listed by name', async t => {
  const f = await fixture(t);
  await gitSource(t, f.profile);
  assert.deepEqual([...await f.writer.marketNames()], []);
  await f.writer.addMarketSource(source);
  assert.deepEqual(f.sources(), [source.name]);
  assert.deepEqual([...await f.writer.marketNames()], [source.name]);
});

test('retired execution or a held Host lease adds no marketplace source', async t => {
  const f = await fixture(t);
  await gitSource(t, f.profile);
  f.state.current = false;
  await assert.rejects(f.writer.addMarketSource(source), /retired/);
  await assert.rejects(f.writer.marketNames(), /retired/);
  f.state.current = true;
  f.state.lease = false;
  await assert.rejects(f.writer.addMarketSource(source), /lease revoked/);
  assert.deepEqual(f.sources(), []);
});

test('execution retiring at the last check before the source is published leaves no marketplace source', async t => {
  const counted = await fixture(t);
  await gitSource(t, counted.profile);
  const published: boolean[] = [];
  counted.state.checks = 0;
  counted.state.onCheck = () => { published.push(counted.sources().length > 0); };
  await counted.writer.addMarketSource(source);
  const firstPublished = published.indexOf(true) + 1;
  assert.ok(firstPublished > 3);
  const f = await fixture(t);
  await gitSource(t, f.profile);
  f.state.checks = 0;
  f.state.retireAfter = firstPublished - 2;
  await assert.rejects(f.writer.addMarketSource(source), /retired/);
  assert.deepEqual(f.sources(), []);
});

test('market plugin installs through the Host and is found again by its source identity', async t => {
  const f = await fixture(t);
  assert.equal(f.writer.findGhost(manifest.id, null), null);
  assert.deepEqual(await f.writer.pluginDetail(pluginId), { releaseId, manifest });
  const installed = await f.install();
  assert.equal(installed.pluginId, pluginId);
  assert.equal(installed.version, manifest.version);
  assert.equal(f.ledger()?.version, manifest.version);
  assert.deepEqual(f.writer.findGhost(manifest.id, null), installed);
  assert.equal(f.writer.findGhost(manifest.id, 'other-team'), null);
});

test('execution retired while installing leaves no plugin or market record', async t => {
  for (const stage of ['prompt', 'download'] as const) {
    await t.test(stage, async t => {
      const f = await fixture(t);
      if (stage === 'prompt') f.state.onPrompt = () => { f.state.current = false; };
      else f.state.onFetch = () => { f.state.current = false; };
      await assert.rejects(f.install(), /PRECONDITION_FAILED/);
      if (stage === 'prompt') assert.equal(f.state.prompts, 1);
      assert.deepEqual(f.manager.listReadOnly(), []);
      assert.equal(f.ledger(), null);
    });
  }
});

test('a held Host lease refuses the market install before anything is placed', async t => {
  const f = await fixture(t);
  f.state.lease = false;
  await assert.rejects(f.install(), /lease revoked/);
  assert.equal(f.state.prompts, 0);
  assert.deepEqual(f.manager.listReadOnly(), []);
});

test('a setup writer retired after consent stops the Host install before placement', async t => {
  const f = await fixture(t);
  const live = { armed: false, passes: 0, checks: 0 };
  const writer = {
    assertCurrent() {
      live.checks++;
      if (live.armed && live.passes-- <= 0) throwIpcError('PRECONDITION_FAILED', 'Setup writer retired');
    },
    async check() {}, publishLocked() {}, recordWritten() {},
  } as unknown as SetupWriter;
  const prompt = async () => { live.armed = true; live.passes = 1; return true; };
  await assert.rejects(f.writer.installPlugin(pluginId, { expectedReleaseId: releaseId }, prompt, writer), /writer retired/);
  assert.ok(live.checks > 2);
  assert.deepEqual(f.manager.listReadOnly(), []);
  assert.equal(f.ledger(), null);
});

test('source-disabled plugin is switched off through the Host and a retired execution leaves it unchanged', async t => {
  const f = await fixture(t);
  const installed = await f.install();
  assert.equal(installed.enabled, true);
  f.state.current = false;
  await assert.rejects(f.writer.setPluginEnabled(installed, false), /retired/);
  f.state.current = true;
  assert.equal(f.writer.findGhost(manifest.id, null)?.enabled, true);
  await f.writer.setPluginEnabled(installed, false);
  assert.equal(f.writer.findGhost(manifest.id, null)?.enabled, false);
});

test('a deferred Host install is reported as needing readback', async () => {
  const ghost = { manifest, enabled: true, approval: { state: 'approved', revision: '1' }, namespace: null, dir: '/nonexistent' };
  const writer = createSetupPluginWriter({
    sourceNames: async () => [], addSource: async () => {}, detail: async () => ({ releaseId, manifest: manifest as never }),
    install: async () => ({ deferred: true, ghost: ghost as never }), roster: () => [], setEnabled: async () => {},
  }, () => {});
  await assert.rejects(writer.installPlugin(pluginId, { expectedReleaseId: releaseId }, async () => true), /readback/);
});
