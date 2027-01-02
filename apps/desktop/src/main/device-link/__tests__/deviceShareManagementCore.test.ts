import { describe, expect, it, vi } from 'vitest';
import { captureDeviceShareAccess, deviceShareFailureReason, deviceShareSnapshot } from '../deviceShareManagementCore.js';

const view = { shareId: 'share', deviceName: 'Studio', hostDeviceId: 'device', online: true };
const unavailable = async (): Promise<never> => { throw new Error('offline'); };

describe('device share management', () => {
  it('names only predefined failure reasons and never repeats other error text', () => {
    expect(deviceShareFailureReason(new Error('DEVICE_SHARE_UNAVAILABLE'))).toBe('DEVICE_SHARE_UNAVAILABLE');
    expect(deviceShareFailureReason(new Error('AGENT_NET_OWNER_CHANGED'))).toBe('AGENT_NET_OWNER_CHANGED');
    expect(deviceShareFailureReason(new Error('Studio at https://host/private'))).toBe('OTHER');
    expect(deviceShareFailureReason('DEVICE_SHARE_UNAVAILABLE')).toBe('OTHER');
  });

  it('keeps owned grants available for revocation while incoming directories are unavailable', async () => {
    const snapshot = await deviceShareSnapshot(async () => ({ shares: [view] }), unavailable, () => {});
    expect(snapshot).toEqual({ platform: process.platform, owned: [view], received: [], unread: { received: true } });
  });

  it('keeps received devices available when the local directory fails, and reports a complete outage', async () => {
    expect(await deviceShareSnapshot(unavailable, async () => ({ shares: [view] }), () => {}))
      .toEqual({ platform: process.platform, owned: [], received: [view], unread: { owned: true } });
    await expect(deviceShareSnapshot(unavailable, unavailable, () => {})).rejects.toThrow('DEVICE_SHARE_UNAVAILABLE');
  });

  it('names only the shares whose source could not be read and omits the marker for a complete directory', async () => {
    const empty = async () => ({ shares: [] });
    expect(await deviceShareSnapshot(empty, async () => ({ shares: [view], unread: ['other'] }), () => {}))
      .toEqual({ platform: process.platform, owned: [], received: [view], unread: { received: ['other'] } });
    expect(await deviceShareSnapshot(empty, async () => ({ shares: [view] }), () => {}))
      .toEqual({ platform: process.platform, owned: [], received: [view] });
  });

  it('never delivers a partial directory across an account boundary', async () => {
    const check = vi.fn(() => { throw new Error('owner changed'); });
    await expect(deviceShareSnapshot(async () => ({ shares: [view] }), unavailable, check)).rejects.toThrow('owner changed');
  });

  it('invalidates old operations when control is disabled and enabled between checks', () => {
    const settings = { agentNetEnabled: true, remoteControlEnabled: true, remoteControlRevocationVersion: 1 };
    const read = () => settings;
    const previous = captureDeviceShareAccess(read);
    expect(previous()).toBe(true);
    settings.remoteControlEnabled = false;
    settings.remoteControlRevocationVersion++;
    const disabled = captureDeviceShareAccess(read);
    expect(disabled()).toBe(false);
    settings.remoteControlEnabled = true;
    expect(disabled()).toBe(false);
    expect(previous()).toBe(false);
    expect(captureDeviceShareAccess(read)()).toBe(true);
    settings.agentNetEnabled = false;
    expect(captureDeviceShareAccess(read)()).toBe(false);
  });
});
