import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { createDeviceLinkSettingsStore, getRemoteControlAccountForSession } from '../../../../desktop/src/main/device-link/settings-store.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { captureCatalogPolicy } from './providerCatalogPolicyCore.js';

test('catalog policy requires a published setting for the current account', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-control-settings-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'account-a' });
  t.after(() => {
    commitVolatileAppSession('signed-out');
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    getRemoteControlAccount: getRemoteControlAccountForSession,
    preserveUnreadable: false,
    withAvailabilityPolicyMutation: async (_id, work) => work(),
  });
  await store.writeDeviceLinkSetting('remoteControlEnabled', true);
  const previous = captureCatalogPolicy(profile);
  commitVolatileAppSession('cloud', 'account-b');
  assert.throws(() => previous.check(), /PERMISSION_DENIED/);
  assert.throws(() => captureCatalogPolicy(profile), /PERMISSION_DENIED/);
  await store.activateRemoteControlAccount();
  assert.throws(() => captureCatalogPolicy(profile), /PERMISSION_DENIED/);
  commitVolatileAppSession('cloud', 'account-a');
  await store.activateRemoteControlAccount();
  assert.doesNotThrow(() => captureCatalogPolicy(profile));
});
