import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readDeviceAccessEpoch, withDeviceAccessFence } from '../deviceAccessFence.js';
import { createDeviceLinkSettingsStore } from '../settings-store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('device access transaction fence', () => {
  it('serializes revocation with an active save and invalidates an old grant after reauthorization', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-device-fence-'));
    roots.push(root);
    const store = createDeviceLinkSettingsStore({ getUserDataDir: () => root,
      withAvailabilityPolicyMutation: async (_provider, work) => work(), preserveUnreadable: false });
    await store.writeDeviceLinkSetting('remoteControlEnabled', true);
    const initial = readDeviceAccessEpoch(root);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const save = withDeviceAccessFence(root, async () => { entered(); await resume; });
    await held;
    let revoked = false;
    const revoke = store.writeDeviceLinkSetting('remoteControlEnabled', false).then(() => { revoked = true; });
    // real-wait: Allow the competing file-lock attempt to reach the operating system.
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(revoked).toBe(false);
    expect(readDeviceAccessEpoch(root)).toBe(initial);
    release();
    await save;
    await revoke;
    const revokedEpoch = readDeviceAccessEpoch(root);
    expect(revokedEpoch).not.toBe(initial);
    await store.writeDeviceLinkSetting('remoteControlEnabled', true);
    expect(readDeviceAccessEpoch(root)).not.toBe(revokedEpoch);
    expect(readDeviceAccessEpoch(root)).not.toBe(initial);
  });

  it('refuses an interrupted epoch swap rather than treating it as a new profile', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-device-fence-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'device-control-access-epoch.bak'), 'old');
    expect(() => readDeviceAccessEpoch(root)).toThrow('recovery is required');
  });
});
