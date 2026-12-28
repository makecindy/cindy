// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const list = vi.hoisted(() => ({ devices: null as unknown[] | null }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  readDeviceLinkDeviceList: () => list.devices,
  readRegisteredDeviceIds: () => null,
  subscribeDeviceLinkDeviceListChanges: () => () => undefined,
}));

import { readIdleSeconds, readIsViewed } from '../updateQueueHost';

describe('looking at an older computer before updating it', () => {
  const invoke = vi.fn();

  afterEach(() => {
    list.devices = null;
    invoke.mockReset();
    vi.unstubAllGlobals();
  });

  const connect = () => vi.stubGlobal('electronAPI', { deviceLink: { invoke } });

  it.each([
    ['someone looks at its screen', { sessions: [{ peerDeviceId: 'phone', kind: 'desktop', displayIds: [], controlling: false }] }, true],
    ['nobody looks at its screen', { sessions: [] }, false],
    ['it is too old to say', new Error('INVALID_REQUEST'), false],
    ['the question failed', new Error('INVOKE_TIMEOUT'), null],
    ['the answer makes no sense', 'yes', null],
  ])('%s', async (_name, answer, expected) => {
    connect();
    invoke.mockImplementation(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    await expect(readIsViewed('old')).resolves.toBe(expected);
    expect(invoke).toHaveBeenCalledWith('old', 'device-link:remote-desktop:v1', [{ op: 'sessions' }], { background: true });
  });

  it('does not ask when remote desktop is off there', async () => {
    connect();
    list.devices = [{ deviceId: 'old', remoteDesktopEnabled: false }];
    await expect(readIsViewed('old')).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not take a missing answer for an idle computer', async () => {
    connect();
    invoke.mockRejectedValue(new Error('NOT_CONNECTED'));
    await expect(readIdleSeconds('old')).resolves.toBeNull();
  });
});
