import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { snapshot, plugin, installFacts } from '../../../../desktop/src/main/setup-migration/__tests__/fixtures.js';
import type { SetupMigrationProgress } from '../../../../desktop/src/shared/setupMigration.js';
import { createDeviceSetupMigration, type DeviceSetupPorts } from './deviceSetupMigration.js';

function fixture(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'migration-leaf-')));
  t.after(() => fs.promises.rm(profile, { recursive: true, force: true }));
  const root = ownerScopedPath(profile, 'one');
  const file = path.join(root, 'setup-migration-state.json');
  const memory = path.join(root, 'memory-settings.json');
  const installed = path.join(root, 'installed');
  const documents = [{}, {}];
  const sources = new Map([['a', new AbortController()], ['b', new AbortController()]]);
  const progress: [object, SetupMigrationProgress][] = [];
  const confirms: object[] = [];
  const state = {
    owner: 'one', ownerGeneration: 1, device: 'self', authorization: {}, boundaryPending: false,
    profileHoldGeneration: 1, profile, valid: true, pluginEnabled: true,
    lease: { profile, assertCurrent() { if (!state.valid) throw Error('released'); } },
    list: async () => {}, discover: async () => {}, install: async () => {}, confirm: async () => {}, afterInstall: () => {},
  };
  function caller(senderId: number) {
    const cancel = new AbortController();
    let check = () => false;
    return { document: documents[senderId], senderId, signal: cancel.signal, cancel,
      registerReplyCheck(fn: () => boolean) { check = fn; }, reply: () => check() };
  }
  const unused = (): never => assert.fail('unexpected external effect');
  const ports: DeviceSetupPorts = {
    current(senderId) { return { ...state, document: documents[senderId] }; },
    pairing: id => sources.get(id)?.signal ?? null,
    async confirm(doc) { confirms.push(doc); await state.confirm(); return true; },
    progress(doc, event) { progress.push([doc, event]); },
    bind(ownerRoot, check) {
      return {
        platform: process.platform, now: Date.now,
        async listDevices() {
          await state.list();
          return [...sources.keys()].map(deviceId => ({
            deviceId, name: deviceId, platform: 'darwin', isSelf: false, online: true,
            controlEnabled: true, remoteControlEnabled: true, lastSeenAt: null,
          }));
        },
        async invokeRemote(id, request) {
          if (request.action === 'caps') return { setupSnapshot: 1 };
          await state.discover();
          return snapshot({
            plugins: [plugin({ ghostId: 'sample', enabled: state.pluginEnabled })],
            skills: [{ name: 'sample', version: '1', origin: 'installed', enabled: true, catalogScope: 'market' }],
            settings: [{ id: 'memory', values: { maker: id === 'b' } }, { id: 'appShortcuts', values: { unsupported: true } }],
          });
        },
        targetGhosts: () => [], catalog: async () => new Map([
          ['plg_sample', { pluginId: 'plg_sample', releaseId: 'one', version: '1.0.0', consent: null }],
        ]), marketNames: async () => new Set(),
        localSkills: async () => new Map(), providerIds: async () => new Set(), mcpIds: async () => new Set(),
        builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: unused,
        access: () => ({ remoteControlEnabled: false, keepAwake: false }),
        looksNew: async () => true, legacyMigrated: () => false, checklistItemDone: () => false,
        source: {
          platform: process.platform, now: Date.now, settingsGroups: [], readRendererPrefs: unused, readPlugins: unused,
          pluginSetupReady: unused, readMarketSources: unused, readSkills: unused, readMcpServers: unused,
          readProviders: unused, isUserProvider: unused, readBuiltinToolOverrides: unused, readAccess: unused,
          readHints: unused, readSshHosts: unused,
        },
        transfer: () => ({
          transfer: unused, createProvider: unused, createMcpServer: unused, hasBuiltinKey: unused, storeBuiltinKey: unused,
          pluginInstanceKey: unused, storePluginSecrets: unused, generateSshKey: unused, addSshHost: unused,
        }),
        apply: {
          marketNames: unused, addMarketSource: unused, async pluginDetail() {
            return { releaseId: 'one', manifest: {
              schemaVersion: 3, id: 'sample', version: '1.0.0', name: 'Sample', kind: 'chip', entry: 'index.js',
            } };
          },
          async installPlugin(id, options, prompt) {
            assert.equal(options.expectedReleaseId, 'one');
            assert.ok(await prompt({ initiator: 'user', origin: 'market', facts: installFacts('sample') }));
            check();
            fs.mkdirSync(ownerRoot, { recursive: true });
            fs.writeFileSync(installed, id, { flag: 'wx' });
            state.afterInstall();
            return { instanceKey: id, approval: 'one', enabled: true };
          },
          findGhost: () => null, setPluginEnabled: unused, setSkillEnabled: unused, pluginSetupMissing: unused,
          findSkill: async () => null,
          async installSkill(name) {
            await state.install();
            check();
            fs.mkdirSync(ownerRoot, { recursive: true });
            const absolutePath = path.join(ownerRoot, 'installed');
            check();
            fs.writeFileSync(absolutePath, name, { flag: 'wx' });
            state.afterInstall();
            return { absolutePath };
          },
        },
      };
    },
  };
  const migration = createDeviceSetupMigration(ports);
  const first = caller(0), second = caller(1);
  const plan = async (who = first, source = 'a') => {
    const answer = await migration.preview(who, source);
    assert.deepEqual(answer.settings.map(item => item.id), ['memory']);
    return { planId: answer.planId, keys: ['skill:sample', 'settings:memory'], approvedPluginKeys: [] };
  };
  const clean = () => {
    assert.deepEqual([file, memory, installed].map(p => fs.existsSync(p)), [false, false, false]);
    assert.deepEqual(progress.filter(([, event]) => event.phase === 'done'), []);
    if (fs.existsSync(root)) assert.deepEqual(fs.readdirSync(root), []);
  };
  return { migration, state, sources, first, second, plan, root, file, memory, installed, progress, clean, documents, confirms };
}

function intercept(t: TestContext, target: string, point: 'staged' | 'retry' | 'published', change: () => void) {
  const { openSync, closeSync, renameSync } = fs;
  let fd: number | undefined;
  let hits = 0;
  t.after(() => {
    Object.assign(fs, { openSync, closeSync, renameSync });
    assert.equal(hits, 1);
  });
  fs.openSync = (file, flags, mode) => {
    const handle = openSync(file, flags, mode);
    if (String(file).startsWith(target + '.') && String(file).endsWith('.tmp')) fd = handle;
    return handle;
  };
  fs.closeSync = handle => {
    closeSync(handle);
    if (handle !== fd) return;
    fd = undefined;
    if (point === 'staged') { hits++; change(); }
  };
  fs.renameSync = (from, to) => {
    if (to === target && point === 'retry' && !hits) {
      hits++;
      change();
      throw Object.assign(Error('busy'), { code: 'EBUSY' });
    }
    renameSync(from, to);
    if (to === target && point === 'published') { hits++; queueMicrotask(change); }
  };
}

test('setup sources, guide and dismissal use the same account file', async t => {
  const f = fixture(t);
  assert.deepEqual((await f.migration.sources(f.first)).map(s => s.deviceId), ['a', 'b']);
  const guide = await f.migration.firstRunGuide(f.first);
  assert.equal(guide.recommendedSource?.deviceId, 'a');
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).suggestionDismissed, true);
  assert.equal((await f.migration.firstRunGuide(f.second)).show, false);
  assert.equal((await f.migration.dismiss(f.first, { kind: 'checklist' })).lastRun, null);
});

test('setup consumes only the latest paired preview from the original document and owner', async t => {
  const f = fixture(t);
  const first = await f.plan();
  const other = await f.plan(f.second, 'b');
  await assert.rejects(f.migration.apply(f.first, other));
  await assert.rejects(f.migration.apply(f.second, first));
  const newer = await f.plan(f.first, 'b');
  await assert.rejects(f.migration.apply(f.first, first));
  f.sources.set('b', new AbortController());
  await assert.rejects(f.migration.apply(f.first, newer));
  const current = await f.plan();
  f.state.owner = 'two';
  await assert.rejects(f.migration.apply(f.first, current));
  assert.equal(fs.existsSync(ownerScopedPath(f.state.profile, 'two')), false);
  f.clean();
});

test('setup rejects a late preview when a newer source wins', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.state.discover = async () => { entered.resolve(); await release.promise; };
  const earlier = f.plan();
  await entered.promise;
  f.state.discover = async () => {};
  const latest = await f.plan(f.first, 'b');
  release.resolve();
  await assert.rejects(earlier);
  await f.migration.apply(f.first, latest);
  assert.equal(JSON.parse(fs.readFileSync(f.memory, 'utf8')).maker, true);
});

test('setup drops old sources after owner switch, cancellation, navigation or lease loss', async t => {
  for (const reason of ['account', 'cancel', 'navigate', 'lease', 'auth']) {
    const f = fixture(t);
    f.state.list = async () => {
      if (reason === 'account') f.state.ownerGeneration++;
      if (reason === 'cancel') f.first.cancel.abort();
      if (reason === 'navigate') f.documents[0] = {};
      if (reason === 'lease') f.state.valid = false;
      if (reason === 'auth') f.state.authorization = {};
    };
    await assert.rejects(f.migration.sources(f.first));
    assert.equal(f.first.reply(), false);
    f.clean();
  }
});

for (const point of ['staged', 'retry'] as const) {
  test('setup dismiss blocks revoked ' + point + ' publication and cleans up', async t => {
    const f = fixture(t);
    intercept(t, f.file, point, () => f.state.profileHoldGeneration++);
    await assert.rejects(f.migration.dismiss(f.first, { kind: 'checklist' }));
    f.clean();
  });
}

test('setup apply revocation during staging leaves no setting, state or completion', async t => {
  const f = fixture(t);
  const plan = await f.plan();
  intercept(t, f.memory, 'staged', () => f.state.valid = false);
  await assert.rejects(f.migration.apply(f.first, { ...plan, keys: ['settings:memory'] }));
  f.clean();
});

test('setup apply admission survives neither a hold change nor lost pairing before installation', async t => {
  for (const reason of ['hold', 'source', 'cancel', 'boundary']) {
    const f = fixture(t);
    const plan = await f.plan();
    f.state.install = async () => {
      if (reason === 'hold') f.state.profileHoldGeneration++;
      if (reason === 'source') f.sources.get('a')!.abort();
      if (reason === 'cancel') f.first.cancel.abort();
      if (reason === 'boundary') f.state.boundaryPending = true;
    };
    await assert.rejects(f.migration.apply(f.first, plan));
    f.clean();
  }
});

test('setup same-window apply keeps the committed receipt on hold and refuses replay', async t => {
  const f = fixture(t);
  const request = await f.plan();
  intercept(t, f.file, 'published', () => f.state.profileHoldGeneration++);
  const answer = await f.migration.apply(f.first, request);
  assert.deepEqual(answer.results.map(r => r.outcome), ['done', 'done']);
  assert.equal(f.first.reply(), true);
  assert.equal(fs.readFileSync(f.installed, 'utf8'), 'sample');
  assert.equal(JSON.parse(fs.readFileSync(f.memory, 'utf8')).maker, false);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).lastRun.sourceDeviceId, 'a');
  assert.deepEqual(f.progress.map(([doc, item]) => [doc === f.first.document, item.phase]),
    [[true, 'running'], [true, 'running'], [true, 'done'], [true, 'done']]);
  await assert.rejects(f.migration.apply(f.first, request));
  assert.equal(f.progress.length, 4);
});

test('setup hold after a setting commit delivers the completed step without a new state write', async t => {
  const f = fixture(t);
  const request = await f.plan();
  intercept(t, f.memory, 'published', () => f.state.profileHoldGeneration++);
  const answer = await f.migration.apply(f.first, { ...request, keys: ['settings:memory'] });
  assert.equal(answer.results[0].outcome, 'done');
  assert.equal(f.first.reply(), true);
  assert.equal(fs.existsSync(f.file), false);
});

test('setup dismissal delivers after hold but never to a replacement account', async t => {
  const f = fixture(t);
  intercept(t, f.file, 'published', () => f.state.profileHoldGeneration++);
  await f.migration.dismiss(f.first, { kind: 'checklist' });
  assert.equal(f.first.reply(), true);
  f.state.ownerGeneration++;
  assert.equal(f.first.reply(), false);
});

test('setup confirmation goes only to the requesting document and expires on navigation', async t => {
  const f = fixture(t);
  const request = await f.plan(f.second, 'b');
  f.state.confirm = async () => { f.documents[1] = {}; };
  await assert.rejects(f.migration.apply(f.second, { ...request, keys: ['plugin:_root:sample'] }));
  assert.equal(f.confirms.length, 1);
  assert.equal(f.confirms[0], f.second.document);
  f.clean();
});

test('setup reports the original installation when hold advances after installing an enabled skill', async t => {
  const f = fixture(t);
  const request = await f.plan();
  f.state.afterInstall = () => queueMicrotask(() => f.state.profileHoldGeneration++);
  const answer = await f.migration.apply(f.first, { ...request, keys: ['skill:sample'] });
  assert.equal(answer.results[0].outcome, 'done');
  assert.equal(fs.readFileSync(f.installed, 'utf8'), 'sample');
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.first.reply(), true);
});

test('setup reports the original installation when hold advances before disabling an installed plugin', async t => {
  const f = fixture(t);
  f.state.pluginEnabled = false;
  const request = await f.plan();
  f.state.afterInstall = () => f.state.profileHoldGeneration++;
  const answer = await f.migration.apply(f.first, { ...request, keys: ['plugin:_root:sample'] });
  assert.deepEqual(answer.results.map(r => [r.key, r.outcome]), [['plugin:_root:sample', 'failed']]);
  assert.equal(fs.readFileSync(f.installed, 'utf8'), 'plg_sample');
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.first.reply(), true);
  assert.deepEqual(f.progress.filter(([, event]) => event.phase !== 'running').map(([doc, event]) => [doc === f.first.document, event.phase]),
    [[true, 'failed']]);
});

test('setup never reports a committed migration to a successor account', async t => {
  const f = fixture(t);
  const request = await f.plan();
  intercept(t, f.file, 'published', () => f.state.ownerGeneration++);
  await assert.rejects(f.migration.apply(f.first, request));
  assert.equal(f.first.reply(), false);
  assert.equal(fs.existsSync(f.file), true);
  assert.equal(f.progress.some(([, event]) => event.phase === 'done'), false);
});

test('setup cannot run the same plan again after the response is lost', async t => {
  const f = fixture(t);
  const request = await f.plan();
  await f.migration.apply(f.first, request);
  const count = f.progress.length;
  await assert.rejects(f.migration.apply(f.first, request));
  assert.equal(f.progress.length, count);
  assert.equal(fs.readFileSync(f.installed, 'utf8'), 'sample');
});
