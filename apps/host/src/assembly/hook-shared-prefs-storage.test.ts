import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { commitHostSharedProjectPrefs, commitHostSharedProviderSource } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.ts';
import { getHostWorkspaceProviderSourceStore, listWorkspaceProviderSources } from '../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts';
import {
  adoptedMap, createHookStorageFixture, expireLocks, hasPref, hasSource, makePref, modHref,
  padJson, readPair, readPrefs, readSources, runUnderLock, seedAlphaTelegram, seedEmpty,
  seedPair, seedTelegramOwnedWithPendingFeishu, spawnChildScript, waitThenTrigger, writeJson, writePair,
  type PrefsDoc, type SourcesDoc,
} from '../test-support/hook-shared-prefs-fixture.ts';

for (const targetProvider of ['user-choice', null] as const) {
  test(`P2-crash-between-files-recovers-edited-origin-for-${targetProvider ?? 'clear'}`, async t => {
    const f = await createHookStorageFixture(t);
    seedTelegramOwnedWithPendingFeishu(f);
    const href = (rel: string) => new URL(rel, import.meta.url).href;
    const dead = spawnChildScript(`
      import { configureHostOwner } from '${href('../agent/claude-auth.mjs')}';
      import { commitHostSharedProviderSource } from '${href('../../../desktop/src/main/hook-control/sharedProjectPrefs.ts')}';
      import { getHostWorkspaceProviderSourceStore } from '${href('../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts')}';
      configureHostOwner({ userDataDir: process.argv[1], ownerId: 'fixture' });
      getHostWorkspaceProviderSourceStore().onChanged(() => process.exit(73));
      const providerId = process.argv[2] === 'null' ? null : process.argv[2];
      await commitHostSharedProviderSource({ teamId: null, workspace: 'alpha', providerId });
    `, [f.profile, String(targetProvider)]);
    assert.equal(dead.status, 73, dead.stderr);
    assert.equal(readPrefs(f).sharedOrigin?.alpha, 'telegram');
    assert.match(readSources(f).editedProofs?.alpha ?? '', /^[a-f0-9]{64}$/);
    expireLocks([f.prefsFile, f.sourceFile], dead.pid!);
    const fresh = spawnChildScript(`
      import { configureHostOwner } from '${href('../agent/claude-auth.mjs')}';
      import { commitHostSharedProjectPrefs } from '${href('../../../desktop/src/main/hook-control/sharedProjectPrefs.ts')}';
      configureHostOwner({ userDataDir: process.argv[1], ownerId: 'fixture' });
      const res = await commitHostSharedProjectPrefs(null);
      process.stdout.write(JSON.stringify(res.adopted));
    `, [f.profile]);
    t.diagnostic(JSON.stringify({ p2Mode: targetProvider ?? 'clear', p2Interrupted: dead.pid, p2Restarted: fresh.pid, p2InterruptedStatus: dead.status, p2RestartStatus: fresh.status }));
    assert.notEqual(fresh.pid, dead.pid);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.deepEqual(JSON.parse(fresh.stdout.trim().split('\n').at(-1)!), ['feishu']);
    assert.equal(adoptedMap(readPrefs(f))?.feishu, true);
    assert.equal(readPrefs(f).sharedOrigin?.alpha, 'edited');
    assert.equal(readPrefs(f).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')?.model, 'tg-model');
    if (targetProvider === null) {
      assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha'), false);
    } else {
      assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === targetProvider), true);
    }
    assert.ok(listWorkspaceProviderSources().every(row => !Object.hasOwn(row, 'adoptionProof')));
  });
}

test('L1-F3a-storage-crash-between-files: fresh child recovers adoptionProof cleanly and strips proof from public reads', async t => {
  const f = await createHookStorageFixture(t);
  const initial = seedPair(f);
  const run = (phase: string) => spawnChildScript(`
    import { configureHostOwner } from '${modHref('../agent/claude-auth.mjs')}';
    import { commitHostSharedProjectPrefs } from '${modHref('../../../desktop/src/main/hook-control/sharedProjectPrefs.ts')}';
    import { getHostWorkspaceProviderSourceStore } from '${modHref('../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts')}';
    configureHostOwner({ userDataDir: process.argv[1], ownerId: 'fixture' });
    if (process.argv[2] === 'interrupt') getHostWorkspaceProviderSourceStore().onChanged(() => process.exit(73));
    const first = await commitHostSharedProjectPrefs(null);
    const second = await commitHostSharedProjectPrefs(null);
    process.stdout.write(JSON.stringify([first.adopted, second.adopted, first.prefs[0].model]));
  `, [f.profile, phase]);
  const dead = run('interrupt');
  assert.equal(dead.status, 73, dead.stderr);
  assert.equal(readPair(f)[0], initial[0]);
  assert.notEqual(readPair(f)[1], initial[1]);
  expireLocks([f.prefsFile, f.sourceFile], dead.pid!);
  const fresh = run('recover');
  assert.notEqual(fresh.pid, dead.pid);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.stdout.trim().split('\n').at(-1)!), [['telegram'], [], 'tg-model']);
  assert.equal(readPrefs(f).sharedOrigin?.alpha, 'telegram');
  assert.deepEqual(readSources(f).entries.map(row => row.providerId), ['tg-prov', 'manual-other', 'tg-prov']);
  assert.ok(listWorkspaceProviderSources().every(row => !Object.hasOwn(row, 'adoptionProof')));
});

for (const [title, target, bytes] of [
  ['L1-F3a-size-preflight-1048520: override-settings-file rejects oversized prefs before either publication', 'prefs', 1048520],
  ['L1-F3a-size-preflight-1048110: override-settings-file rejects near-limit prefs before either publication', 'prefs', 1048110],
  ['L1-F3a-size-preflight-source: rejects oversized source before either publication', 'source', 1048520],
] as const) {
  test(title, async t => {
    const f = await createHookStorageFixture(t);
    const initial = seedPair(f, undefined, target === 'prefs' ? bytes : 0);
    const expectedPair = target === 'source' ? [initial[0], padJson(JSON.parse(initial[1]) as SourcesDoc, bytes)] : initial;
    if (target === 'source') writeJson(f.sourceFile, expectedPair[1]);
    else assert.equal(Buffer.byteLength(initial[0]), bytes);
    await assert.rejects(() => commitHostSharedProjectPrefs(null, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld }));
    assert.deepEqual(readPair(f), expectedPair);
    if (target === 'prefs') writeJson(f.prefsFile, { ...JSON.parse(initial[0]) as PrefsDoc, padding: '' });
    else writeJson(f.sourceFile, initial[1]);
    const recovered = await commitHostSharedProjectPrefs(null, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld });
    assert.deepEqual(recovered.adopted, ['telegram']);
    assert.equal(readPrefs(f).sharedOrigin?.alpha, 'telegram');
  });
}

test('L1-F3a-lock-corrupt-authority: commitHostSharedProjectPrefs waits on locks, fails closed on corrupt files, and aborts on hold/generation', async t => {
  const f = await createHookStorageFixture(t);
  seedAlphaTelegram(f);
  const res = await runUnderLock(`${f.prefsFile}.lock`, 'l1-prefs-lock', () => commitHostSharedProjectPrefs(null, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld }), {
    onRelease() {
      const raw = readPrefs(f);
      assert.equal(adoptedMap(raw)?.telegram, undefined);
      raw.entries.push(makePref('slack', 'beta', 'slack-concurrent', { teamId: 'T1' }));
      writeJson(f.prefsFile, raw);
    },
  });
  assert.deepEqual(res.adopted, ['telegram']);
  assert.equal(hasPref(f, e => e.channel === 'slack' && e.workspace === 'beta'), true);
  assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'tg-prov'), true);

  const f2 = await createHookStorageFixture(t);
  writePair(f2, { version: 1, migrated: { telegram: true }, entries: [makePref('telegram', 'alpha', 'tg-model')] }, '{corrupt-source');
  await assert.rejects(() => commitHostSharedProjectPrefs(null, { assertWritable: f2.assertNotHeld, assertCurrent: f2.assertNotHeld }));
  assert.equal(fs.readFileSync(f2.sourceFile, 'utf8'), '{corrupt-source');
  for (const trigger of [() => f2.hold(true), () => f2.login('fixture')] as const) {
    seedAlphaTelegram(f2);
    f2.hold(false);
    await assert.rejects(() => runUnderLock(`${f2.prefsFile}.lock`, 'l1-auth', () => commitHostSharedProjectPrefs(null, { assertWritable: f2.assertNotHeld, assertCurrent: f2.assertNotHeld }), {
      whileHeld: () => waitThenTrigger(trigger),
    }));
    assert.equal(adoptedMap(readPrefs(f2))?.telegram, undefined);
    assert.equal(hasSource(f2, e => e.channel === 'shared'), false);
  }
});

test('L1-2A-provider-source-atomic: commitHostSharedProviderSource preserves corrupt prefs, aborts on hold/generation, and recovers editedProofs after prefs EACCES', async t => {
  const f = await createHookStorageFixture(t);
  seedEmpty(f);
  await assert.rejects(() => runUnderLock(`${f.prefsFile}.lock`, 'l1-2a-corrupt',
    () => commitHostSharedProviderSource({ teamId: null, workspace: 'repo', providerId: 'prov-a' }, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld }),
    { onRelease: () => writeJson(f.prefsFile, '{corrupt') }));
  assert.equal(fs.readFileSync(f.prefsFile, 'utf8'), '{corrupt');
  assert.deepEqual(readSources(f).entries, []);

  const f2 = await createHookStorageFixture(t);
  seedTelegramOwnedWithPendingFeishu(f2);
  const rename = fs.renameSync;
  let sourceWritten = false;
  const deny = t.mock.method(fs, 'renameSync', (a: fs.PathLike, b: fs.PathLike) => {
    if (b === f2.sourceFile) sourceWritten = true;
    if (sourceWritten && b === f2.prefsFile) throw Object.assign(new Error('write denied'), { code: 'EACCES' });
    return rename(a, b);
  });
  await assert.rejects(() => commitHostSharedProviderSource({ teamId: null, workspace: 'alpha', providerId: 'user-choice' }, { assertWritable: f2.assertNotHeld, assertCurrent: f2.assertNotHeld }));
  deny.mock.restore();
  assert.equal(readPrefs(f2).sharedOrigin?.alpha, 'telegram');
  assert.match(readSources(f2).editedProofs?.alpha ?? '', /^[a-f0-9]{64}$/);
  const recovered = await commitHostSharedProjectPrefs(null, { assertWritable: f2.assertNotHeld, assertCurrent: f2.assertNotHeld });
  assert.deepEqual(recovered.adopted, ['feishu']);
  assert.equal(readPrefs(f2).sharedOrigin?.alpha, 'edited');
  assert.equal(hasSource(f2, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'user-choice'), true);
  assert.ok(listWorkspaceProviderSources().every(row => !Object.hasOwn(row, 'adoptionProof')));
  const f3 = await createHookStorageFixture(t);
  seedTelegramOwnedWithPendingFeishu(f3);
  const beforePair = readPair(f3);
  await assert.rejects(() => runUnderLock(`${f3.prefsFile}.lock`, 'l1-2a-hold',
    () => commitHostSharedProviderSource({ teamId: null, workspace: 'alpha', providerId: 'user-choice' }, { assertWritable: f3.assertNotHeld, assertCurrent: f3.assertNotHeld }),
    { whileHeld: () => waitThenTrigger(() => f3.hold(true)) }));
  assert.deepEqual(readPair(f3), beforePair);
  assert.equal(readSources(f3).editedProofs, undefined);
  assert.equal(getHostWorkspaceProviderSourceStore().inspect().status, 'ready');
});
