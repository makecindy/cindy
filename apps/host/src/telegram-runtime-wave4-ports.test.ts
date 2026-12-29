import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { createHostOfficialTelegramConnection } from './official-telegram-connection.ts';
import { createOfficialConnectionProjection } from './telegram-runtime.ts';

async function fixture(t: TestContext) {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), 'host-official-projection-'));
  configureUserDataDir(profile);
  let owner = 'first';
  let hold = 0;
  let admitted = true;
  const lease = { profile, assertCurrent() { assert.ok(admitted, 'writer revoked'); } };
  const assertOwner = () => assert.equal(owner, 'first', 'owner changed');
  const runtime = createHostOfficialTelegramConnection({
    accountFingerprint: 'synthetic-owner', ownerRoot: profile,
    admission: lease, isCurrent: () => owner === 'first', assertWritable: assertOwner,
    agents: [], deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'fixture' }),
    getAuthToken: async () => null, refreshAuthToken: async () => false, getTelegramUrl: () => '',
  });
  const bridge = createOfficialConnectionProjection(Object.assign(runtime, { async setProjectRemoved() {} }), profile, assertOwner, () => hold);
  t.after(async () => { bridge.stop(); runtime.close(); await rm(profile, { recursive: true, force: true }); });
  assert.equal(bridge.connection(lease), null);
  runtime.start();
  await runtime.preparation();
  bridge.start();
  const port = bridge.connection(lease)!;
  return {
    runtime, bridge, port, lease, profile, settings: port.officialSettings(),
    switchOwner() { owner = 'second'; }, revoke() { admitted = false; }, advanceHold() { ++hold; },
  };
}

test('official settings and binding operations share one active connection and the original writer', async t => {
  const { runtime, bridge, port, lease, profile, settings } = await fixture(t);
  assert.equal(bridge.connection(null), null);
  assert.equal(bridge.connection(lease), port);
  assert.equal(port.officialSettings(), settings);
  assert.equal(port.manager(), settings.manager);
  assert.throws(() => bridge.connection({ ...lease }), /Another official IM writer/);
  settings.store.setCompanionBotId('telegram', 'fixture-companion');
  assert.equal(runtime.officialSettings().store.get().companionBotIds?.telegram, 'fixture-companion');
  assert.match(await readFile(path.join(profile, 'slack-hook.json'), 'utf8'), /fixture-companion/);
  let refreshes = 0;
  t.mock.method(runtime.officialSettings().manager, 'refreshHello', () => { ++refreshes; return false; });
  port.projectsChanged({ mappingChanged: true, releasedNames: [] });
  assert.equal(refreshes, 1);
  const current = runtime.officialSettings();
  assert.deepEqual(port.manager().snapshot(), current.manager.snapshot());
  t.mock.method(runtime, 'officialSettings', () => ({ ...current, manager: { ...current.manager } }));
  assert.throws(settings.manager.snapshot, /Official IM connection changed/);
});

for (const boundary of ['switchOwner', 'revoke', 'advanceHold', 'stop'] as const) {
  test(`retained operations refuse access after ${boundary}`, async t => {
    const f = await fixture(t);
    const write = f.settings.store.setCompanionBotId;
    const snapshot = f.port.manager().snapshot;
    write('telegram', 'original');
    const file = path.join(f.profile, 'slack-hook.json');
    const before = await readFile(file);
    if (boundary === 'stop') { f.bridge.stop(); f.bridge.start(); } else f[boundary]();
    assert.throws(() => write('telegram', 'unexpected'));
    assert.throws(snapshot);
    assert.throws(() => f.port.projectsChanged({ mappingChanged: true, releasedNames: [] }));
    assert.deepEqual(await readFile(file), before);
    if (boundary === 'stop' || boundary === 'advanceHold') {
      const next = f.bridge.connection(f.lease)!;
      assert.notEqual(next, f.port);
      assert.equal(next.officialSettings().store.get().companionBotIds?.telegram, 'original');
    }
  });
}

test('a queued team revocation rechecks the captured writer at the manager commit', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  let writes = 0;
  t.mock.method(f.runtime.officialSettings().manager, 'revokeTeam', async (_id: string, commit: () => void) => {
    await gate.promise;
    commit();
    ++writes;
    return true;
  });
  const result = f.settings.manager.revokeTeam('team');
  f.revoke();
  gate.resolve();
  await assert.rejects(Promise.resolve(result), /writer revoked/);
  assert.equal(writes, 0);
});

test('a missing official connection stays unavailable and another profile cannot acquire it', async t => {
  const f = await fixture(t);
  const absent = createOfficialConnectionProjection(null, f.profile, assert.fail, () => 0);
  absent.start();
  assert.equal(absent.connection(f.lease), null);
  f.bridge.stop();
  f.bridge.start();
  assert.throws(() => f.bridge.connection({ ...f.lease, profile: path.dirname(f.profile) }), /PROFILE_MISMATCH/);
});
