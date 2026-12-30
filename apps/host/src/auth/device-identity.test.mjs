import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';
import { writeReplacementDeviceId } from '../../../desktop/src/main/deviceId.ts';
import { createHostAdoptedDeviceIdentity } from '../assembly/adopted-device-identity.ts';
import {
  canRegisterHostDevice,
  getOrCreateHostDeviceId,
  hasAdoptedDesktopProfileMarker,
  readSessionDeviceId,
  resolveAdoptedOrHostDeviceId,
  resolveSessionDevice,
  serializeHostSession,
} from './device-identity.mjs';
import { HostRefreshDeferredError, refreshHostSession } from './refresh.mjs';
import { resolveAccountUser } from './resolve-account-user.ts';

test('Host identity persists per profile and differs between installations', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-device-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = getOrCreateHostDeviceId(path.join(root, 'a'), '');
  assert.equal(getOrCreateHostDeviceId(path.join(root, 'a'), ''), a);
  assert.notEqual(getOrCreateHostDeviceId(path.join(root, 'b'), ''), a);
  const raw = serializeHostSession('global', 'synthetic-refresh', a);
  assert.equal(resolveSessionDevice(raw, () => 'desktop', ''), a);
  assert.equal(canRegisterHostDevice(raw, () => 'desktop', ''), true);
  assert.throws(() => resolveSessionDevice(raw, () => 'desktop', 'other'), /identity changed/);
});
test('legacy records remain refreshable but cannot displace a desktop connection', () => {
  const raw = serializeAuthSessionRecord('cn', 'synthetic-old-refresh');
  assert.equal(resolveSessionDevice(raw, () => 'physical', ''), 'physical');
  assert.equal(canRegisterHostDevice(raw, () => 'physical', ''), false);
  assert.equal(canRegisterHostDevice(raw, () => 'physical', 'physical'), false);
  assert.equal(canRegisterHostDevice(raw, () => 'physical', 'isolated-preview'), true);
});
test('refresh rotation preserves the identity bound at login', async () => {
  let raw = serializeHostSession('global', 'synthetic-old-refresh', 'host-test');
  const store = { read: key => (key === AUTH_SESSION_KEY ? raw : null), write: (key, value) => { assert.equal(key, AUTH_SESSION_KEY); raw = value; } };
  await refreshHostSession({ store, refresh: async () => ({ accessToken: 'synthetic-access', refreshToken: 'synthetic-new-refresh' }),
    withVaultLock: task => task(), buildRegion: 'global' });
  assert.equal(readSessionDeviceId(raw), 'host-test');
  assert.equal(JSON.parse(raw).refreshToken, 'synthetic-new-refresh');
});
test('corrupt identity fails closed without replacing the profile identity', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-device-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'host-device.json');
  fs.writeFileSync(file, '{incomplete');
  assert.throws(() => getOrCreateHostDeviceId(root, ''));
  assert.equal(fs.readFileSync(file, 'utf8'), '{incomplete');
  assert.throws(() => readSessionDeviceId(JSON.stringify({ version: 1, realm: 'global', refreshToken: 'synthetic', hostDeviceId: '../bad' })), /Invalid/);
});

test('adopted desktop profile allows registering desktop device identity without creating host-device.json', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-adopted-device-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktopRaw = serializeAuthSessionRecord('cn', 'synthetic-desktop-refresh');
  assert.equal(canRegisterHostDevice(desktopRaw, () => 'desktop-id', '', { adopted: false }), false);
  assert.equal(canRegisterHostDevice(desktopRaw, () => 'desktop-id', '', { adopted: true }), true);
  assert.equal(canRegisterHostDevice(null, () => 'desktop-id', '', { adopted: true }), false);

  const adoptedId = resolveAdoptedOrHostDeviceId(root, () => 'desktop-id', true, '');
  assert.equal(adoptedId, 'desktop-id');
  assert.equal(fs.existsSync(path.join(root, 'host-device.json')), false);

  const reloginRaw = serializeHostSession('cn', 'synthetic-relogin-refresh', adoptedId);
  assert.equal(canRegisterHostDevice(reloginRaw, () => 'desktop-id', '', { adopted: true }), true);
  assert.equal(canRegisterHostDevice(reloginRaw, () => 'desktop-id', '', { adopted: false }), false);

  const staleHostRaw = serializeHostSession('cn', 'synthetic-old-host-refresh', 'old-host-uuid');
  assert.equal(resolveSessionDevice(staleHostRaw, () => 'desktop-id', '', { adopted: true }), 'desktop-id');
  assert.equal(canRegisterHostDevice(staleHostRaw, () => 'desktop-id', '', { adopted: true }), false);
  assert.equal(resolveSessionDevice(staleHostRaw, () => 'desktop-id', '', { adopted: false }), 'old-host-uuid');
  assert.equal(canRegisterHostDevice(staleHostRaw, () => 'desktop-id', '', { adopted: false }), true);

  assert.equal(resolveSessionDevice(desktopRaw, () => 'desktop-id', 'override-dev', { adopted: true }), 'override-dev');
  assert.equal(canRegisterHostDevice(desktopRaw, () => 'desktop-id', 'override-dev', { adopted: true }), true);
  assert.equal(resolveAdoptedOrHostDeviceId(root, () => 'desktop-id', true, 'override-dev'), 'override-dev');
  const overrideBoundRaw = serializeHostSession('cn', 'synthetic-override-refresh', 'override-dev');
  assert.equal(canRegisterHostDevice(overrideBoundRaw, () => 'desktop-id', 'override-dev', { adopted: true }), true);
  assert.equal(canRegisterHostDevice(reloginRaw, () => 'desktop-id', 'override-dev', { adopted: true }), false);

  const standaloneId = resolveAdoptedOrHostDeviceId(root, () => 'desktop-id', false, '');
  assert.notEqual(standaloneId, 'desktop-id');
  assert.equal(fs.existsSync(path.join(root, 'host-device.json')), true);
});

test('adopted refresh refuses to rotate or rewrite Desktop session when profile is held or handover is lost', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-adopted-hold-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let held = false;
  let admissionValid = true;
  const identity = createHostAdoptedDeviceIdentity({
    admission: {
      assertCurrent() {
        if (!admissionValid) throw new Error('HANDOVER_UNVERIFIED');
      },
    },
    isProfileHeldSync: () => held,
    profileDir: () => root,
    syncDeviceLinkRegistration: () => {},
    readMachineIdSync: () => 'machine-id-a',
  });

  let stored = serializeAuthSessionRecord('global', 'desktop-refresh-initial');
  let writeCount = 0;
  let refreshCount = 0;
  const makeStore = () => ({
    read: (key) => (key === AUTH_SESSION_KEY ? stored : null),
    write: (key, value, assertCommit) => {
      assertCommit?.();
      writeCount += 1;
      if (key === AUTH_SESSION_KEY) stored = value;
    },
  });

  held = true;
  await assert.rejects(
    resolveAccountUser({
      realm: 'global',
      epoch: 1,
      baseUrl: 'https://fixture.invalid',
      expectedOwner: null,
      profile: () => root,
      packageRegion: () => 'global',
      adoptedDesktopIdentity: () => identity.isAdoptedDesktopProfile,
      assertWritable: identity.assertAdoptedWritable,
      stale: () => false,
      dispatchProfile: () => 1,
      clearAccount: () => {},
      mismatch: () => new Error('MISMATCH'),
      setToken: () => {},
      setDevice: () => {},
      fetch: async () => assert.fail('unexpected fetch'),
    }, {
      createCredentialStore: async () => makeStore(),
      CindyAuthClient: class {
        async refresh() {
          refreshCount += 1;
          return { accessToken: 'a', refreshToken: 'r' };
        }
        async getMe() {
          return assert.fail('unexpected getMe');
        }
      },
      refreshHostSession,
      hostAccountVaultLock: () => task => task(),
      machineId: () => () => 'machine-id-a',
    }),
    HostRefreshDeferredError,
  );
  assert.equal(refreshCount, 0);
  assert.equal(writeCount, 0);
  assert.equal(JSON.parse(stored).refreshToken, 'desktop-refresh-initial');

  held = false;
  admissionValid = false;
  await assert.rejects(
    resolveAccountUser({
      realm: 'global',
      epoch: 1,
      baseUrl: 'https://fixture.invalid',
      expectedOwner: null,
      profile: () => root,
      packageRegion: () => 'global',
      adoptedDesktopIdentity: () => identity.isAdoptedDesktopProfile,
      assertWritable: identity.assertAdoptedWritable,
      stale: () => false,
      dispatchProfile: () => 1,
      clearAccount: () => {},
      mismatch: () => new Error('MISMATCH'),
      setToken: () => {},
      setDevice: () => {},
      fetch: async () => assert.fail('unexpected fetch'),
    }, {
      createCredentialStore: async () => makeStore(),
      CindyAuthClient: class {
        async refresh() {
          refreshCount += 1;
          return { accessToken: 'a', refreshToken: 'r' };
        }
        async getMe() {
          return assert.fail('unexpected getMe');
        }
      },
      refreshHostSession,
      hostAccountVaultLock: () => task => task(),
      machineId: () => () => 'machine-id-a',
    }),
    HostRefreshDeferredError,
  );
  assert.equal(refreshCount, 0);
  assert.equal(writeCount, 0);

  admissionValid = true;
  await assert.rejects(
    resolveAccountUser({
      realm: 'global',
      epoch: 1,
      baseUrl: 'https://fixture.invalid',
      expectedOwner: null,
      profile: () => root,
      packageRegion: () => 'global',
      adoptedDesktopIdentity: () => identity.isAdoptedDesktopProfile,
      assertWritable: identity.assertAdoptedWritable,
      stale: () => false,
      dispatchProfile: () => 1,
      clearAccount: () => {},
      mismatch: () => new Error('MISMATCH'),
      setToken: () => {},
      setDevice: () => {},
      fetch: async () => assert.fail('unexpected fetch'),
    }, {
      createCredentialStore: async () => makeStore(),
      CindyAuthClient: class {
        async refresh() {
          refreshCount += 1;
          held = true;
          return { accessToken: 'access-rotated', refreshToken: 'refresh-rotated' };
        }
        async getMe() {
          return assert.fail('unexpected getMe');
        }
      },
      refreshHostSession,
      hostAccountVaultLock: () => task => task(),
      machineId: () => () => 'machine-id-a',
    }),
    HostRefreshDeferredError,
  );
  assert.equal(refreshCount, 1);
  assert.equal(writeCount, 1);
  assert.equal(JSON.parse(stored).refreshToken, 'refresh-rotated');

  held = false;
  await assert.rejects(
    resolveAccountUser({
      realm: 'global',
      epoch: 1,
      baseUrl: 'https://fixture.invalid',
      expectedOwner: null,
      profile: () => root,
      packageRegion: () => 'global',
      adoptedDesktopIdentity: () => identity.isAdoptedDesktopProfile,
      assertWritable: identity.assertAdoptedWritable,
      stale: () => false,
      dispatchProfile: () => 1,
      clearAccount: () => {},
      mismatch: () => new Error('MISMATCH'),
      setToken: () => {},
      setDevice: () => {},
      fetch: async () => assert.fail('unexpected fetch'),
    }, {
      createCredentialStore: async () => makeStore(),
      CindyAuthClient: class {
        async refresh() {
          refreshCount += 1;
          held = true;
          stored = serializeAuthSessionRecord('global', 'desktop-newer-refresh');
          return { accessToken: 'access-stale', refreshToken: 'refresh-stale' };
        }
        async getMe() {
          return assert.fail('unexpected getMe');
        }
      },
      refreshHostSession,
      hostAccountVaultLock: () => task => task(),
      machineId: () => () => 'machine-id-a',
    }),
    HostRefreshDeferredError,
  );
  assert.equal(refreshCount, 2);
  assert.equal(writeCount, 1);
  assert.equal(JSON.parse(stored).refreshToken, 'desktop-newer-refresh');

  held = false;
  const user = await resolveAccountUser({
    realm: 'global',
    epoch: 1,
    baseUrl: 'https://fixture.invalid',
    expectedOwner: null,
    profile: () => root,
    packageRegion: () => 'global',
    adoptedDesktopIdentity: () => identity.isAdoptedDesktopProfile,
    assertWritable: identity.assertAdoptedWritable,
    stale: () => false,
    dispatchProfile: () => 1,
    clearAccount: () => {},
    mismatch: () => new Error('MISMATCH'),
    setToken: () => {},
    setDevice: (_id, canRegister) => {
      identity.setResolvedDevice(canRegister);
    },
    fetch: async () => assert.fail('unexpected fetch'),
  }, {
    createCredentialStore: async () => makeStore(),
    CindyAuthClient: class {
      async refresh() {
        return { accessToken: 'access-ok', refreshToken: 'desktop-newer-refresh' };
      }
      async getMe() {
        held = true;
        return { membership: { id: 'owner-1', name: 'Owner', kind: 'personal' }, passportId: 'pp-1' };
      }
    },
    refreshHostSession,
    hostAccountVaultLock: () => task => task(),
    machineId: () => () => 'machine-id-a',
  });
  assert.equal(user?.id, 'owner-1');
  assert.equal(identity.isRemoteIdentityReady(), false);
  held = false;
  assert.equal(identity.isRemoteIdentityReady(), true);
  admissionValid = false;
  assert.equal(identity.isRemoteIdentityReady(), false);
});

test('XDT_DEVICE_ID_OVERRIDE clears retiredDeviceIds in Agent-Net assembly and adopted marker aligns CLI device identity', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-adopted-override-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replacementId = writeReplacementDeviceId(root, 'hardware-machine-id');
  assert.notEqual(replacementId, 'hardware-machine-id');

  assert.equal(hasAdoptedDesktopProfileMarker(root), false);
  fs.writeFileSync(
    path.join(root, WRITER_ADMISSION_MARKER_FILE),
    JSON.stringify({ version: 1, profile: root }),
    { mode: 0o600 },
  );
  assert.equal(hasAdoptedDesktopProfileMarker(root), true);
  assert.equal(resolveAdoptedOrHostDeviceId(root, () => replacementId, hasAdoptedDesktopProfileMarker(root), ''), replacementId);
  assert.equal(fs.existsSync(path.join(root, 'host-device.json')), false);

  fs.writeFileSync(path.join(root, WRITER_ADMISSION_MARKER_FILE), '{corrupt', { mode: 0o600 });
  assert.throws(() => hasAdoptedDesktopProfileMarker(root), /Invalid adopted profile marker|JSON/);

  const previousOverride = process.env.XDT_DEVICE_ID_OVERRIDE;
  t.after(() => {
    if (previousOverride === undefined) delete process.env.XDT_DEVICE_ID_OVERRIDE;
    else process.env.XDT_DEVICE_ID_OVERRIDE = previousOverride;
  });

  const identity = createHostAdoptedDeviceIdentity({
    admission: { assertCurrent() {} },
    isProfileHeldSync: () => false,
    profileDir: () => root,
    syncDeviceLinkRegistration: () => {},
    readMachineIdSync: () => 'hardware-machine-id',
  });
  const ports = identity.createAgentNetIdentityPorts({
    realm: 'global',
    base: 'https://fixture.invalid',
    credentials: async () => ({
      read: () => null,
      write: () => {},
      encrypt: v => Buffer.from(v, 'utf8').toString('base64'),
      decrypt: v => Buffer.from(v, 'base64').toString('utf8'),
    }),
    getSubject: () => 'owner-1',
    isOwnerWritable: () => true,
  });
  assert.ok(ports.identityStore);

  process.env.XDT_DEVICE_ID_OVERRIDE = 'override-dev-id';
  const overrideDeviceId = identity.activateAccountDevice();
  assert.equal(overrideDeviceId, 'override-dev-id');
  const overrideSeed = await ports.identityStore.ensureSeed({
    base: 'https://fixture.invalid',
    subject: 'owner-1',
    deviceId: overrideDeviceId,
  });
  assert.equal(overrideSeed.seedContext.includes('/replacement/'), false);

  delete process.env.XDT_DEVICE_ID_OVERRIDE;
  const replacementDeviceId = identity.activateAccountDevice();
  assert.equal(replacementDeviceId, replacementId);
  const replacementRead = await ports.identityStore.read({
    base: 'https://fixture.invalid',
    subject: 'owner-1',
    deviceId: replacementDeviceId,
  });
  assert.ok(replacementRead?.seedContext.endsWith(`/replacement/${replacementId}`));
});
