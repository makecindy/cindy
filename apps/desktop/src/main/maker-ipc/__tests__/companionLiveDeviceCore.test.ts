import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION, providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import { afterEach, expect, it } from 'vitest';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { setHostClientMode } from '../../host-client-mode.js';
import { desktopCompanionReceiver } from '../companionLiveDeviceCore.js';
import { createCompanionLiveReadCore } from '../companionLiveReadCore.js';

afterEach(() => setHostClientMode(false));

it('only a standalone Desktop serves same-account companion reads and retires the old receiver on attachment', async () => {
  let reads = 0;
  const serve = createCompanionLiveReadCore({
    async localView(guard) {
      reads++;
      await Promise.resolve();
      guard();
      return { companions: [], conversations: {}, sessions: {} };
    },
    async localHistory() { throw new Error('Unexpected history'); },
    async localReply() { throw new Error('Unexpected reply'); },
    invalid() { throw new Error('Unexpected request'); },
  });
  const read = desktopCompanionReceiver(serve)!;
  const request = { version: COMPANION_LIVE_VERSION, kind: 'list' };
  const invoke = (controllerDeviceId: string, channel: string = COMPANION_LIVE_CHANNEL) =>
    runDeviceLinkInvokeContext({ controllerDeviceId, channel }, () => read(undefined, request));
  expect(() => read({ controllerDeviceId: 'phone' }, request)).toThrow(/PERMISSION_DENIED/);
  expect(() => invoke('phone', 'other')).toThrow(/PERMISSION_DENIED/);
  for (const peer of ['', sharedTaskGuestPeer('t', 'u', 'phone'), providerShareGuestPeer('s', 'u', 'phone')])
    expect(() => invoke(peer)).toThrow(/PERMISSION_DENIED/);
  expect(reads).toBe(0);
  await expect(invoke('phone')).resolves.toEqual({ version: COMPANION_LIVE_VERSION, companions: [], conversations: {}, sessions: {} });
  const pending = invoke('phone');
  setHostClientMode(true);
  expect(desktopCompanionReceiver(serve)).toBeNull();
  expect(() => invoke('phone')).toThrow(/PERMISSION_DENIED/);
  await expect(pending).rejects.toThrow(/PERMISSION_DENIED/);
  expect(reads).toBe(2);
});
