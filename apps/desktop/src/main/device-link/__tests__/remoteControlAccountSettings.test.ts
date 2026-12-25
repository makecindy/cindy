import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDeviceLinkSettingsStore } from '../settings-store.js';

let profile: string;
afterEach(() => fs.rmSync(profile, { recursive: true, force: true }));

function setup(legacy: boolean) {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'account-control-'));
  const file = path.join(profile, 'device-link-settings.json');
  fs.writeFileSync(file, JSON.stringify({ remoteControlEnabled: legacy }));
  let account = 'a';
  const createStore = () => createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    getRemoteControlAccount: () => account,
    withAvailabilityPolicyMutation: async (_provider, work) => work(),
    preserveUnreadable: true,
  });
  return { file, store: createStore(), other: createStore(), switchTo: (next: string) => { account = next; } };
}

it.each([true, false])('isolates choices and keeps the legacy default (%s)', async legacy => {
  const { store, other, switchTo, file } = setup(legacy);
  await store.activateRemoteControlAccount();
  expect(store.readDeviceLinkSettings().remoteControlEnabled).toBe(legacy);
  await Promise.all([
    store.writeDeviceLinkSetting('remoteControlEnabled', false),
    other.writeDeviceLinkSetting('keepAwake', true),
  ]);

  switchTo('b');
  expect(other.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
  await other.activateRemoteControlAccount();
  await other.writeDeviceLinkSetting('remoteControlEnabled', true);
  switchTo('a');
  expect(store.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
  const before = other.readDeviceLinkSettings().remoteControlRevocationVersion ?? 0;
  await store.activateRemoteControlAccount();
  await other.activateRemoteControlAccount();
  expect(store.readDeviceLinkSettings()).toMatchObject({
    remoteControlEnabled: false, keepAwake: true, remoteControlRevocationVersion: before + 1,
  });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).remoteControlEnabled).toBe(false);

  switchTo('b');
  await store.activateRemoteControlAccount();
  expect(store.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
  switchTo('c');
  await store.activateRemoteControlAccount();
  expect(store.readDeviceLinkSettings().remoteControlEnabled).toBe(legacy);
});

it('keeps a new account off when its settings cannot be published', async () => {
  const { store, other, switchTo } = setup(true);
  await store.activateRemoteControlAccount();
  switchTo('b');
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    expect(other.readDeviceLinkSettings(true).remoteControlEnabled).toBe(false);
    expect(other.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: false } });
    throw new Error('write failed');
  });
  try {
    await expect(store.activateRemoteControlAccount()).rejects.toThrow('write failed');
    expect(other.readDeviceLinkSettings(true).remoteControlEnabled).toBe(false);
    expect(other.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: false } });
  } finally {
    rename.mockRestore();
  }
});

it('projects remoteControlEnabled in inspectDeviceLinkSettings when switching back fails to write', async () => {
  const { store, other, switchTo } = setup(true);
  await store.activateRemoteControlAccount();
  await store.writeDeviceLinkSetting('remoteControlEnabled', false);
  switchTo('b');
  await store.activateRemoteControlAccount();
  expect(store.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
  expect(store.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: true } });

  switchTo('a');
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw new Error('write failed');
  });
  try {
    await expect(store.activateRemoteControlAccount()).rejects.toThrow('write failed');
    expect(store.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
    expect(store.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: false } });
    expect(other.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: false } });
  } finally {
    rename.mockRestore();
  }
});

it('projects legacy and boundary-pending remoteControlEnabled as off in inspectDeviceLinkSettings', async () => {
  const { file } = setup(true);
  let account: string | null | false = 'a';
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => path.dirname(file),
    getRemoteControlAccount: () => account,
    withAvailabilityPolicyMutation: async (_provider, work) => work(),
    preserveUnreadable: true,
  });
  expect(store.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: false } });
  account = false;
  expect(store.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: false } });
  account = null;
  expect(store.inspectDeviceLinkSettings()).toMatchObject({ status: 'ready', value: { remoteControlEnabled: true } });
});
