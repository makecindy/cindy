import { describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer } from '@cindy/device-link';
import { createPeerRestartNoticeTracker, reconcileReceivedShareRestartState } from '../peerRestartNotice.js';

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

  it('isolates sibling executors under the same share when a healthy peer authorizes or closes', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    const m1 = providerShareHostPeer('share-multi', 'exec-m1');
    const m2 = providerShareHostPeer('share-multi', 'exec-m2');

    tracker.noteRestarting(m1);
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.isRestarting(m2)).toBe(false);
    expect(tracker.isRestarting('share:share-multi')).toBe(true);

    tracker.noteAuthorized(m2);
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);
    expect(tracker.isRestarting('share:share-multi')).toBe(true);

    tracker.noteTerminallyClosed(m2);
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);

    const wakeM1 = vi.fn();
    const wakeShare = vi.fn();
    tracker.onRecovered(m1, wakeM1);
    tracker.onRecovered('share:share-multi', wakeShare);
    tracker.noteRecovered(m1);
    expect(wakeM1).toHaveBeenCalledOnce();
    expect(wakeShare).toHaveBeenCalledOnce();
    expect(tracker.isRestarting(m1)).toBe(false);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);

    tracker.noteAuthorized(m2);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);

    tracker.noteAuthorized(m1);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(false);
    expect(tracker.wasRecentlyRestarted('share:share-multi')).toBe(false);

    tracker.noteRestarting(m1);
    tracker.noteRestarting(m2);
    tracker.noteTerminallyClosed('share:share-multi');
    expect(tracker.wasRecentlyRestarted(m1)).toBe(false);
    expect(tracker.wasRecentlyRestarted(m2)).toBe(false);
    expect(tracker.wasRecentlyRestarted('share:share-multi')).toBe(false);
  });

  it('preserves restart grace during transient directory REST unavailability and clears on authoritative pause/removal', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    const lastObserved = new Map<string, boolean>();
    const activeShare = { shareId: 'share-rest', status: 'active', hostDeviceId: 'owner-pc', hostDeviceOnline: true };
    const m1 = providerShareHostPeer('share-rest', 'exec-m1');

    reconcileReceivedShareRestartState(tracker, lastObserved, [activeShare], [activeShare]);
    tracker.noteRestarting(m1);
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);

    reconcileReceivedShareRestartState(tracker, lastObserved, [], [activeShare]);
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);
    expect(lastObserved.get('share-rest')).toBe(true);

    reconcileReceivedShareRestartState(tracker, lastObserved, [activeShare], [activeShare]);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);

    const pausedShare = { ...activeShare, status: 'paused' };
    reconcileReceivedShareRestartState(tracker, lastObserved, [pausedShare], [pausedShare]);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(false);
    expect(lastObserved.has('share-rest')).toBe(false);

    reconcileReceivedShareRestartState(tracker, lastObserved, [activeShare], [activeShare], new Set(['share-rest']));
    tracker.noteRestarting(m1);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);
    reconcileReceivedShareRestartState(tracker, lastObserved, [], [], new Set());
    expect(tracker.wasRecentlyRestarted(m1)).toBe(false);
    expect(lastObserved.has('share-rest')).toBe(false);
  });

  it('preserves restart notice when partial source failure omits rows without authoritative confirmation', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    const lastObserved = new Map<string, boolean>();
    const activeShare = { shareId: 'share-partial', status: 'active', hostDeviceId: 'owner-pc', hostDeviceOnline: true };
    const m1 = providerShareHostPeer('share-partial', 'exec-m1');

    reconcileReceivedShareRestartState(tracker, lastObserved, [activeShare], [activeShare], new Set(['share-partial']));
    tracker.noteRestarting(m1);
    expect(tracker.isRestarting(m1)).toBe(true);

    reconcileReceivedShareRestartState(tracker, lastObserved, [], [], null);
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(true);
    expect(lastObserved.get('share-partial')).toBe(true);

    reconcileReceivedShareRestartState(tracker, lastObserved, [], [], new Set());
    expect(tracker.isRestarting(m1)).toBe(false);
    expect(tracker.wasRecentlyRestarted(m1)).toBe(false);
    expect(lastObserved.has('share-partial')).toBe(false);
  });

  it('does not wake share:S listeners on healthy sibling M2 recovery while M1 is still restarting', () => {
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    const m1 = providerShareHostPeer('share-sibling', 'exec-m1');
    const m2 = providerShareHostPeer('share-sibling', 'exec-m2');

    tracker.noteRestarting(m1);
    const wakeShare = vi.fn();
    const wakeM1 = vi.fn();
    const wakeM2 = vi.fn();
    tracker.onRecovered('share:share-sibling', wakeShare);
    tracker.onRecovered(m1, wakeM1);
    tracker.onRecovered(m2, wakeM2);

    for (let i = 0; i < 6; i += 1) {
      tracker.noteRecovered(m2);
    }
    expect(wakeM2).toHaveBeenCalledTimes(6);
    expect(wakeM1).not.toHaveBeenCalled();
    expect(wakeShare).not.toHaveBeenCalled();
    expect(tracker.isRestarting(m1)).toBe(true);
    expect(tracker.isRestarting('share:share-sibling')).toBe(true);

    tracker.noteRecovered(m1);
    expect(wakeM1).toHaveBeenCalledOnce();
    expect(wakeShare).toHaveBeenCalledOnce();
    expect(tracker.isRestarting(m1)).toBe(false);
  });
});
