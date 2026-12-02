import { describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer } from '@cindy/device-link';
import { createPeerRestartNoticeTracker } from '../peerRestartNotice.js';

// Unit: peer restart notice tracker (controller-side handling of `link-close('shutdown')`).
// Covers: scoped share peer aliasing (`ps:<share>:<device>` -> `share:<share>`), TTL expiry,
// bounded LRU eviction, instant recovery wakeup, terminal close non-wakeup, and account reset.
// Minimal failing input: a direct-share executor `ps:s1:exec-m` sends `link-close('shutdown')`
// and later recovers; without aliasing, `share:s1` would miss the restart notice and wakeup.
describe('peerRestartNotice', () => {
  it('tracks restarting peers, aliases scoped share host peers to share:<id>, and expires by TTL', () => {
    let now = 1_000;
    const tracker = createPeerRestartNoticeTracker({ now: () => now, ttlMs: 10_000 });
    const hostPeer = providerShareHostPeer('share-1', 'exec-m');

    tracker.noteRestarting(hostPeer);
    expect(tracker.isRestarting(hostPeer)).toBe(true);
    expect(tracker.isRestarting('share:share-1')).toBe(true);
    expect(tracker.isRestarting('share:other')).toBe(false);

    now += 9_999;
    expect(tracker.isRestarting(hostPeer)).toBe(true);
    expect(tracker.isRestarting('share:share-1')).toBe(true);

    now += 1;
    expect(tracker.isRestarting(hostPeer)).toBe(false);
    expect(tracker.isRestarting('share:share-1')).toBe(false);
  });

  it('clears restart state and wakes listeners immediately on peer recovery (including raw deviceId)', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    const hostPeer = providerShareHostPeer('share-2', 'dev-host');
    tracker.noteRestarting(hostPeer);

    const wakePeer = vi.fn();
    const wakeShare = vi.fn();
    const offPeer = tracker.onRecovered(hostPeer, wakePeer);
    const offShare = tracker.onRecovered('share:share-2', wakeShare);

    tracker.noteRecovered('dev-host');

    // Link recovery wakes waiters and stops `isRestarting` waits immediately, while
    // retaining `wasRecentlyRestarted` until a valid authorized poll/caps clears it.
    expect(tracker.isRestarting(hostPeer)).toBe(false);
    expect(tracker.isRestarting('share:share-2')).toBe(false);
    expect(tracker.wasRecentlyRestarted(hostPeer)).toBe(true);
    expect(tracker.wasRecentlyRestarted('share:share-2')).toBe(true);
    expect(wakePeer).toHaveBeenCalledOnce();
    expect(wakeShare).toHaveBeenCalledOnce();

    tracker.noteAuthorized(hostPeer);
    expect(tracker.wasRecentlyRestarted(hostPeer)).toBe(false);
    expect(tracker.wasRecentlyRestarted('share:share-2')).toBe(false);

    offPeer();
    offShare();
    tracker.noteRecovered('dev-host');
    expect(wakePeer).toHaveBeenCalledOnce();
    expect(wakeShare).toHaveBeenCalledOnce();
  });

  it('clears restart state without firing recovery wakeups on terminal close or reset', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    tracker.noteRestarting('dev-a');
    const wake = vi.fn();
    tracker.onRecovered('dev-a', wake);

    tracker.noteTerminallyClosed('dev-a');
    expect(tracker.isRestarting('dev-a')).toBe(false);
    expect(tracker.wasRecentlyRestarted('dev-a')).toBe(false);
    expect(wake).not.toHaveBeenCalled();

    tracker.noteRestarting('dev-b');
    tracker.reset();
    expect(tracker.isRestarting('dev-b')).toBe(false);
    expect(tracker.wasRecentlyRestarted('dev-b')).toBe(false);
    tracker.noteRecovered('dev-a');
    expect(wake).not.toHaveBeenCalled();
  });

  it('evicts the oldest entries when maxEntries is exceeded', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0, maxEntries: 16 });
    for (let i = 0; i < 20; i += 1) tracker.noteRestarting(`dev-${i}`);
    expect(tracker.isRestarting('dev-0')).toBe(false);
    expect(tracker.isRestarting('dev-3')).toBe(false);
    expect(tracker.isRestarting('dev-4')).toBe(true);
    expect(tracker.isRestarting('dev-19')).toBe(true);
  });
});
