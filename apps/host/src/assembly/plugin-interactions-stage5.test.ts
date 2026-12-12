import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assemblePluginInteractions, pluginInteractionCommands } from './plugin-interactions-stage5.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { PluginUsageService } from '../../../desktop/src/main/plugin-usage/service.js';
import type { PluginUsageIdentity } from '../../../desktop/src/shared/pluginUsage.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { finishLegacyLibraryReattach } from '../../../desktop/src/main/cindy-brain/libraryLegacyReattach.js';

const identity: PluginUsageIdentity = { ghostId: 'fixture', displayName: 'Fixture', revision: '1', sourceKind: 'manual',
  stableKey: 'key', pluginId: null, organizationId: null, sourceKey: null, serverRoot: null, version: null, releaseId: null };

for (const change of ['owner', 'hold', 'current']) {
  test('resumes only the admitted library journal and usage binding after waiting for the install lock: ' + change, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'plugin-interaction-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = path.join(dir, 'previous');
    const destination = path.join(dir, 'current');
    const file = path.join(dir, 'journal');
    const journal = { version: 2 as const, fromId: 'previous', toId: 'current', oldLocation: 'default' as const,
      trashName: 'before', newLibrary: null, newStaging: null };
    await mkdir(source);
    await writeFile(path.join(source, 'data'), 'old library');
    await writeFile(file, JSON.stringify(journal));
    let owner = 'original', hold = 0, writes = 0, recoveries = 0;
    const service = new PluginUsageService({ isCurrent: () => true, deviceName: 'fixture', warn() {},
      client: { async tx() { writes++; return { identity, subjectId: 'subject', historyGeneration: 1 }; },
      async query() { return []; } } as unknown as DbClient });
    t.after(() => service.close());
    t.mock.method(service, 'summary', async () => null);
    const lease = { profile: realpathSync.native(dir), assertCurrent() {} };
    const call = assemblePluginInteractions({
      profileDir: dir, lease: () => lease, authority: { owner: () => owner, profileHoldGeneration: () => hold, assertWritable() {} },
      capture: () => ({ assertCurrent() {} }),
      usage: () => ({ lockId: 'fixture', service, identity: () => identity }),
      commands: {},
      library: () => ({
        assertCurrent() {},
        lock: work => withGhostInstallLock('fixture', work),
        grant: async () => 'not-granted',
        run: async check => {
          await finishLegacyLibraryReattach(journal, {
            assertCurrent: check, journalFile: () => file, defaultRoot: id => path.join(dir, id),
            stagingRoot: id => path.join(dir, 'staging', id), trashRoot: () => path.join(dir, 'trash'),
            relocateCustomBinding: async () => {}, assertCustomBindingRelocatable: async () => {},
            customRoot: async () => null, relocateMeta: async () => { recoveries++; }, relocateStaging: async () => {},
          });
        },
      }),
    });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const blocker = withGhostInstallLock('fixture', async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const results = Promise.allSettled([call({}, 'ghosts:usage-summary', ['fixture']), call({}, 'ghosts:library-overview', ['fixture'])]);
    if (change === 'hold') hold++;
    if (change === 'owner') owner = 'second';
    release.resolve();
    await blocker;
    const settled = await results;
    if (change === 'current') {
      assert.deepEqual(settled.map(r => r.status), ['fulfilled', 'fulfilled']);
      assert.equal(await readFile(path.join(destination, 'data'), 'utf8'), 'old library');
      assert.equal(writes, 1); assert.equal(recoveries, 1);
    } else {
      assert.deepEqual(settled.map(r => r.status), ['rejected', 'rejected']);
      assert.equal(await readFile(path.join(source, 'data'), 'utf8'), 'old library');
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), journal);
      assert.equal(writes, 0); assert.equal(recoveries, 0);
    }
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const state = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
      assert.ok(state.first.some(delay => delay > 0));
      t.diagnostic('positive slow-fs delay ' + Math.max(...state.first) + ' ms');
    }
  });
}

test('all 25 internal routes require admission before accessing the original runtime', async () => {
  const call = assemblePluginInteractions({ profileDir: os.tmpdir(), lease: () => null,
    authority: { owner: () => '', profileHoldGeneration: () => 0, assertWritable() {} }, commands: {},
    capture: () => { throw Error('accessed original runtime'); } });
  assert.equal(new Set(pluginInteractionCommands).size, 25);
  for (const key of pluginInteractionCommands) await assert.rejects(call({}, key, []), /ADMISSION_UNAVAILABLE/);
});

for (const expire of [true, false]) {
  test('refreshes directory grants using the admitted hold generation, expire=' + expire, async () => {
    const lease = { profile: realpathSync.native(os.tmpdir()), assertCurrent() {} };
    let hold = 1;
    const effects: string[] = [];
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const call = assemblePluginInteractions({
      profileDir: os.tmpdir(), lease: () => lease, commands: {}, capture: () => ({ assertCurrent() {} }),
      authority: { owner: () => 'a', assertWritable() {}, profileHoldGeneration: () => hold },
      library: () => ({
        assertCurrent() {}, lock: run => run(), run: (_check, refresh) => refresh('/fixture'),
        grant: async (_root, assertWriteAllowed) => {
          entered.resolve();
          await release.promise;
          assertWriteAllowed();
          effects.push('runtime');
          assertWriteAllowed();
          effects.push('persist');
          return 'granted';
        },
      }),
    });
    const result = call({}, 'ghosts:library-relocate', []);
    await entered.promise;
    if (expire) hold++;
    release.resolve();
    if (expire) await assert.rejects(result);
    else assert.equal(await result, 'granted');
    assert.deepEqual(effects, expire ? [] : ['runtime', 'persist']);
  });
}
