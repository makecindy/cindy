import { providerShareGuestPeer } from '@cindy/device-link';
import { describe, expect, it, vi } from 'vitest';
import { createGroupRelayLimits, GROUP_RELAY_WINDOW_MS } from '../host/groupRelayLimits';
import { isRemoteRunLimitError } from '../controller/connectionPool';

const request = { op: 'allocate', agentKind: 'codex', model: 'model', sessionId: 'direct' } as const;
const peer = (device: string, share = 'share-a') => providerShareGuestPeer(share, 'member-a', device);

function fixture() {
  let at = 0;
  const warn = vi.fn();
  const limits = createGroupRelayLimits(() => at, new Map(), warn);
  const success = (share = 'share-a') => limits.allocated('account', peer('direct', share), request, { leaseDurationMs: 60_000 });
  const open = (device: string, share = 'share-a') =>
    limits.prepare('account', peer(device, share), 'task', 'codex', 'model')?.();
  return { warn, limits, success, open, advance(ms: number) { at += ms; } };
}

describe('provider group relay sliding window', () => {
  it('shares a sliding window across devices, isolates shares and throttles sanitized diagnostics', () => {
    const { warn, success, open, advance } = fixture();
    success();
    open('first');
    advance(1_000);
    for (let i = 1; i < 12; i++) open('device-' + i);
    expect(() => open('device-12')).toThrow('[REMOTE_AGENT_BUSY] [MEMBER_RELAY_RATE]');
    expect(() => open('device-13')).toThrow('[MEMBER_RELAY_RATE]');
    expect(warn.mock.calls).toEqual([['provider group guest relay open limited',
      { reason: 'frequency', activeCount: 0, openCount: 12, suppressed: 0 }]]);
    success('share-b');
    expect(open('first', 'share-b')).toBeDefined();
    advance(GROUP_RELAY_WINDOW_MS - 1_000);
    success();
    expect(open('device-14')).toBeDefined();
    expect(() => open('device-15')).toThrow('[MEMBER_RELAY_RATE]');
    expect(warn.mock.calls[1][1]).toMatchObject({ suppressed: 1 });
    advance(1_000);
    expect(open('device-16')).toBeDefined();
    expect(isRemoteRunLimitError('[REMOTE_AGENT_BUSY] [MEMBER_RELAY_RATE]')).toBe(false);
  });

  it('keeps a cached direct task eligible for fallback after another member refreshes health', () => {
    const { limits, advance } = fixture();
    limits.allocated('account', peer('cached'), request, { leaseDurationMs: 30 * 60_000 });
    advance(24 * 60_000);
    limits.allocated('account', providerShareGuestPeer('share-a', 'member-b', 'other'), request, {});
    const open = () => limits.prepare('account', peer('cached'), 'direct', 'codex', 'model')?.();
    expect(open()).toBeUndefined();
    expect(open()).toBeDefined();
    limits.allocated('account', peer('cached'), request, 'history');
    expect(open()).toBeUndefined();
    expect(open()).toBeDefined();
  });

  it('requires recent matching direct evidence and consumes only one matching fallback', () => {
    const { success, limits, advance, open } = fixture();
    success();
    const fallback = () => limits.prepare('account', peer('direct'), 'direct', 'codex', 'model')?.();
    expect(fallback()).toBeUndefined();
    expect(fallback()).toBeDefined();
    expect(limits.prepare('account', peer('other'), 'task', 'codex', 'other')?.()).toBeUndefined();
    expect(limits.prepare('other', peer('other'), 'task', 'codex', 'model')?.()).toBeUndefined();
    expect(limits.prepare('account', 'local', 'task', 'codex', 'model')).toBeUndefined();
    advance(60_000);
    expect(open('after-expiry')).toBeUndefined();
    limits.allocated('account', peer('direct'), { ...request, preferredExecutorDeviceId: 'mini' }, { leaseDurationMs: 60_000 });
    expect(open('after-pinned')).toBeUndefined();
  });
});
