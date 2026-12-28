import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRevokedPeerPresenceGate } from '../revokedPeerPresenceGate';

describe('createRevokedPeerPresenceGate', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('re-arms a transient retry after canProbe is briefly unavailable at the deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const probe = vi.fn(async () => 'transient' as const);
    let canProbe = true;
    const gate = createRevokedPeerPresenceGate({
      canProbe: () => canProbe,
      probe,
      restored: () => undefined,
      release: () => undefined,
    });
    const peer = { deviceId: 'win', name: 'win', online: true, remoteControlEnabled: true };

    gate.revoke(peer.deviceId, false);
    gate.observe(peer);
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);

    canProbe = false;
    await vi.advanceTimersByTimeAsync(15_000);
    canProbe = true;
    gate.observe(peer, gate.directoryRevision());
    await vi.advanceTimersByTimeAsync(0);

    expect(probe).toHaveBeenCalledTimes(2);
  });
});
