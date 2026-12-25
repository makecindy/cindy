import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDesktopDeviceLinkSettingsStore, observeDesktopControlSettings } from '../../../desktop/src/main/device-link/settings-store.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';

function setup(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-attest-')));
  t.after(() => {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  const file = path.join(profile, 'device-link-settings.json');
  const writer = () => {
    const store = createDesktopDeviceLinkSettingsStore({
      getUserDataDir: () => profile, preserveUnreadable: true,
      ...createAvailabilityPolicy(async () => assert.fail('Unexpected share publication')),
    });
    const observer = observeDesktopControlSettings(store, profile);
    t.after(observer.dispose);
    return { store, observer };
  };
  const digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { profile, file, writer, digest };
}

test('the sole Desktop writer attests nothing without a committed, non-default settings file', async t => {
  const { file, writer } = setup(t);
  const { observer } = writer();
  assert.equal(await observer.attest(), undefined);
  fs.writeFileSync(file, '{}');
  assert.equal(await observer.attest(), undefined);
});

test('an attestation reports the exact committed bytes and waits behind a write already queued', async t => {
  const { file, writer, digest } = setup(t);
  const { store, observer } = writer();
  await store.setDeviceControlEnabled('share:a', false);
  const writing = store.setDeviceControlEnabled('share:a', true);
  const attesting = observer.attest();
  await writing;
  const proof = await attesting;
  assert.ok(proof);
  assert.equal(proof.seq, 2);
  assert.equal(proof.digest, digest());
  assert.equal(proof.version, observer.latest()!.version);
  assert.deepEqual(proof.counts, observer.latest()!.counts);
  assert.ok(Object.keys(proof.counts).length);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).disabledControlDeviceIds.length, 0);
});

test('a restarted writer attests the unchanged file from zero without inventing close counts', async t => {
  const { writer, digest } = setup(t);
  const first = writer();
  await first.store.setDeviceControlEnabled('share:a', false);
  await first.store.setDeviceControlEnabled('share:a', true);
  const before = digest();
  first.observer.dispose();
  const second = writer();
  const proof = await second.observer.attest();
  assert.ok(proof);
  assert.equal(proof.seq, 0);
  assert.deepEqual(proof.counts, {});
  assert.notEqual(proof.observer, (await first.observer.attest())?.observer);
  assert.equal(proof.digest, before);
  assert.equal(digest(), before);
});

test('a file changed outside the sole writer retires the observer and is never attested', async t => {
  const { file, writer } = setup(t);
  const { store, observer } = writer();
  await store.setDeviceControlEnabled('share:a', false);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...raw, disabledControlDeviceIds: [] }));
  assert.equal(await observer.attest(), undefined);
  assert.equal(observer.latest(), undefined);
});

test('an attestation waits for the settings file lock held by another writer', async t => {
  const { file, writer } = setup(t);
  const { store, observer } = writer();
  await store.setDeviceControlEnabled('share:a', false);
  fs.writeFileSync(file + '.lock', String(process.pid));
  const alive = setInterval(() => {}, 20);
  t.after(() => clearInterval(alive));
  let settled = false;
  const attesting = observer.attest().finally(() => { settled = true; });
  // real-wait: the settings file lock is retried on real timers by the sole writer, so only real time shows it is still waiting
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(settled, false);
  fs.unlinkSync(file + '.lock');
  assert.ok(await attesting);
});
