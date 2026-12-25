import { describe, expect, it, vi } from 'vitest';

import { GhostSetupInteractionBridge, type GhostSetupInteractionSnapshot } from '../ghostSetupInteractionBridge';

function snapshot(requestId: string): GhostSetupInteractionSnapshot {
  return {
    kind: 'plugin_setup',
    requestId,
    revision: 1,
    ghost: { id: 'gmail', name: 'Gmail' },
    steps: [{ id: 'account', groupId: 'account', groupMode: 'any_of', title: '连接账号', description: '连接 Gmail 账号', phase: 'pending' }],
  };
}

describe('GhostSetupInteractionBridge captured cleanup', () => {
  it('cancels only the requests present when the cleanup was captured', async () => {
    const bridge = new GhostSetupInteractionBridge({ broadcast: vi.fn() });
    const first = vi.fn();
    const second = vi.fn();
    bridge.open('session-1', snapshot('request-1'), first);
    const cleanup = bridge.captureCleanupForSession('session-1', 'session_closed');
    bridge.open('session-1', snapshot('request-2'), second);

    cleanup();
    await Promise.resolve();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });
});
