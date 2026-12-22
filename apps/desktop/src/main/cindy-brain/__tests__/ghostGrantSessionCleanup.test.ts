import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GhostGrantConfirmBridge, type GhostGrantConfirmPayload } from '../ghostGrantConfirmBridge';

const PAYLOAD: GhostGrantConfirmPayload = {
  ghostId: 'xd-mivo',
  ghostName: 'XD Mivo',
  lane: 'attachments',
  items: [{ name: 'frame.png', absPath: '/tmp/frame.png', size: 1 }],
};

describe('GhostGrantConfirmBridge captured cleanup', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('settles only the requests present when the cleanup was captured', async () => {
    const bridge = new GhostGrantConfirmBridge({ broadcast: vi.fn() });
    const old = bridge.request('sess-1', PAYLOAD);
    const cleanup = bridge.captureCleanupForSession('sess-1', 'session_closed');
    const next = bridge.request('sess-1', PAYLOAD);

    cleanup();

    await expect(old).resolves.toEqual({ confirmed: false, reason: 'session_closed' });
    expect(bridge.pendingSnapshots('sess-1')).toHaveLength(1);
    expect(bridge.resolve(bridge.pendingSnapshots('sess-1')[0].request.requestId, { confirmed: true }))
      .toBe(true);
    await expect(next).resolves.toEqual({ confirmed: true, allowDirs: false });
  });
});
