import { describe, expect, it, vi } from 'vitest';

import type { HostPluginPushWindow } from '../hostPluginPushDelivery';
import { deliverHostDeviceLinkPush, isHostDeviceLinkPush } from '../hostDeviceLinkPush';

type Owner = { dataOwnerId: string | null; ownerGeneration: number };
type Fixture = HostPluginPushWindow & { trusted: boolean };

const activeOwner = { dataOwnerId: 'account-a', ownerGeneration: 7 };

function windowFixture(trusted: boolean): Fixture {
  return { webContents: { send: vi.fn() }, trusted };
}

function deliver(
  channel: string,
  payload: unknown,
  windows: Fixture[],
  ownerStamp: unknown,
  current: () => Owner | null = () => activeOwner,
): number {
  return deliverHostDeviceLinkPush(channel, payload, ownerStamp, windows, window => window.trusted, current);
}

describe('deliverHostDeviceLinkPush', () => {
  it('recognizes only the read-only status and connection-issue push channels', () => {
    expect(isHostDeviceLinkPush('device-link:status-changed')).toBe(true);
    expect(isHostDeviceLinkPush('device-link:connection-issue')).toBe(true);
    expect(isHostDeviceLinkPush('device-link:list-devices')).toBe(false);
    expect(isHostDeviceLinkPush('device-link:invoke')).toBe(false);
  });

  it('forwards a Host online status to trusted windows only under the live owner stamp', () => {
    const windows = [windowFixture(true), windowFixture(true), windowFixture(false)];
    const payload = { status: 'online' };

    expect(deliver('device-link:status-changed', payload, windows, undefined)).toBe(0);
    expect(deliver('device-link:status-changed', payload, windows, { ...activeOwner, ownerGeneration: 6 })).toBe(0);
    expect(deliver('device-link:status-changed', payload, windows, { ...activeOwner, dataOwnerId: 'account-b' })).toBe(0);
    expect(deliver('device-link:status-changed', payload, windows, activeOwner, () => null)).toBe(0);
    expect(deliver('device-link:status-changed', payload, windows, activeOwner)).toBe(2);
    for (const window of windows.slice(0, 2)) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
        'device-link:status-changed', payload, activeOwner,
      );
    }
    expect(windows[2].webContents.send).not.toHaveBeenCalled();
  });

  it('forwards a stopped status so the renderer keeps its stop-listening protection', () => {
    const windows = [windowFixture(true)];
    const payload = { status: 'stopped' };
    expect(deliver('device-link:status-changed', payload, windows, activeOwner)).toBe(1);
    expect(windows[0].webContents.send).toHaveBeenCalledExactlyOnceWith(
      'device-link:status-changed', payload, activeOwner,
    );
  });

  it('forwards connection issues and drops malformed payloads', () => {
    const windows = [windowFixture(true)];
    const payload = { issue: { kind: 'unstable', at: 123 } };
    expect(deliver('device-link:connection-issue', payload, windows, activeOwner)).toBe(1);
    expect(deliver('device-link:connection-issue', { issue: { kind: 7 } }, windows, activeOwner)).toBe(0);
    expect(deliver('device-link:status-changed', { status: 'bogus' }, windows, activeOwner)).toBe(0);
    expect(deliver('device-link:status-changed', null, windows, activeOwner)).toBe(0);
    expect(windows[0].webContents.send).toHaveBeenCalledExactlyOnceWith(
      'device-link:connection-issue', payload, activeOwner,
    );
  });

  it('rechecks the live account before each window and stops once it switches', () => {
    const windows = [windowFixture(true), windowFixture(true)];
    let current: Owner | null = activeOwner;
    vi.mocked(windows[0].webContents.send).mockImplementation(() => { current = null; });
    expect(deliver('device-link:status-changed', { status: 'online' }, windows, activeOwner, () => current)).toBe(1);
    expect(windows[1].webContents.send).not.toHaveBeenCalled();
  });
});
