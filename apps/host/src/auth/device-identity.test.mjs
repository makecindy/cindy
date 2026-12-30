import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';
import { getOrCreateHostDeviceId, resolveAdoptedOrHostDeviceId, resolveSessionDevice, serializeHostSession, readSessionDeviceId, canRegisterHostDevice } from './device-identity.mjs';
import { refreshHostSession } from './refresh.mjs';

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
