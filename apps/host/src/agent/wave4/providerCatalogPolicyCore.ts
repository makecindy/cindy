import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderShareReceived } from '@cindy/device-link';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../../desktop/src/main/device-link/newProfileDefaults.js';
import { getRemoteControlAccountForSession, isPublishedRemoteControlEnabled } from '../../../../desktop/src/main/device-link/settings-store.js';
import { isSettingsObject } from '../../../../desktop/src/main/maker-host/settings-inspection.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Provider catalog policy changed');
}

function assertOfficialProfile() {
  const dir = ownerScopedUserDataPath('device-link-relay');
  const relay = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!relay) return;
  if (!relay.isDirectory() || lstatSync(join(dir, 'config.json'), { bigint: true, throwIfNoEntry: false })) denied();
  const agentNet = join(dir, 'agent-net');
  const config = lstatSync(agentNet, { bigint: true, throwIfNoEntry: false });
  if (config && (!config.isDirectory() ||
    ['sharing-v2.enc', 'sharing-v3.enc'].some(name => lstatSync(join(agentNet, name), { bigint: true, throwIfNoEntry: false })))) denied();
}

export function captureCatalogPolicy(profile: string) {
  assertOfficialProfile();
  const account = getRemoteControlAccountForSession();
  const file = join(profile, DEVICE_LINK_SETTINGS_FILE);
  const initial = lstatSync(file, { bigint: true });
  if (!initial.isFile() || initial.nlink !== 1n || initial.size > 4_194_304n) denied();
  function same(stat: typeof initial) {
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino ||
        stat.size !== initial.size || stat.ctimeNs !== initial.ctimeNs || stat.mtimeNs !== initial.mtimeNs) denied();
  }
  const fd = openSync(file, 'r');
  let encryptedOnly: boolean;
  const disabled = new Set<string>();
  try {
    same(fstatSync(fd, { bigint: true }));
    const settings: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    same(fstatSync(fd, { bigint: true }));
    if (!isSettingsObject(settings) || !isPublishedRemoteControlEnabled(settings, account) ||
      ('agentNetOnlyEncrypted' in settings && typeof settings.agentNetOnlyEncrypted !== 'boolean') ||
      ('agentNetPendingSwitch' in settings && settings.agentNetPendingSwitch != null)) denied();
    encryptedOnly = 'agentNetOnlyEncrypted' in settings && settings.agentNetOnlyEncrypted === true;
    if (encryptedOnly) denied();
    if ('disabledControlDeviceIds' in settings) {
      if (!Array.isArray(settings.disabledControlDeviceIds)) denied();
      for (const id of settings.disabledControlDeviceIds) {
        if (typeof id !== 'string') denied();
        disabled.add(id);
      }
    }
  } finally {
    closeSync(fd);
  }
  function check() {
    if (getRemoteControlAccountForSession() !== account) denied();
    same(lstatSync(file, { bigint: true }));
    assertOfficialProfile();
  }
  check();
  const enabled = (row: ProviderShareReceived) => !disabled.has(row.hostDeviceId) && !disabled.has('share:' + row.shareId);
  return {
    check, encryptedOnly, enabled,
    checkRow(row: ProviderShareReceived) {
      if (!enabled(row)) denied();
    },
  };
}
