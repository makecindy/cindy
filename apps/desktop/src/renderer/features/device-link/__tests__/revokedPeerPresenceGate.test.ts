import { describe, expect, it } from 'vitest';
import {
  createRevokedPeerPresenceGate,
  REVOKED_PEER_PROBE_BACKOFF_MS,
  REVOKED_PEER_RECONNECT_DUMP_WINDOW_MS,
  REVOKED_PEER_TRANSIENT_BACKOFF_MS,
} from '../revokedPeerPresenceGate';

describe('revokedPeerPresenceGate', () => {
  const fixedJitter = (ms: number) => ms;
  const baseSnap = (overrides: Partial<Parameters<ReturnType<typeof createRevokedPeerPresenceGate>['evaluatePresence']>[0]> = {}) => ({
    deviceId: 'peer-1',
    deviceName: 'Mac Studio',
    online: true,
    remoteControlEnabled: true,
    remoteDesktopEnabled: false,
    busy: false,
    appVersion: '0.1.204',
    ...overrides,
  });

  it('ignores busy, remoteDesktop, name and version flips on a revoked peer', () => {
    let now = 1_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.evaluatePresence(baseSnap());
    gate.markRevoked('peer-1', 'Mac Studio');

    expect(gate.evaluatePresence(baseSnap({ busy: true }))).toEqual({ action: 'ignore' });
    expect(gate.evaluatePresence(baseSnap({ busy: false }))).toEqual({ action: 'ignore' });
    expect(gate.evaluatePresence(baseSnap({ remoteDesktopEnabled: true }))).toEqual({ action: 'ignore' });
    expect(gate.evaluatePresence(baseSnap({ remoteDesktopEnabled: true, deviceName: 'Mac Pro' }))).toEqual({ action: 'ignore' });
    expect(gate.evaluatePresence(baseSnap({ remoteDesktopEnabled: true, deviceName: 'Mac Pro', appVersion: '0.1.205' }))).toEqual({ action: 'ignore' });
  });

  it('probes on same-state restore re-announcement, escalates backoff on denial, and defers restore signals arriving during backoff', () => {
    let now = 10_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.evaluatePresence(baseSnap());
    gate.markRevoked('peer-1');

    for (let i = 0; i < REVOKED_PEER_PROBE_BACKOFF_MS.length; i++) {
      expect(gate.evaluatePresence(baseSnap())).toEqual({ action: 'probe' });
      const token = gate.beginProbe('peer-1')!;
      expect(token).toBeGreaterThan(0);
      gate.markRevoked('peer-1');
      const ended = gate.endProbe('peer-1', token, 'denied');
      expect(ended).toEqual({ accepted: true, scheduleDeferredMs: null });

      now += 5_000;
      const expectedRemaining = REVOKED_PEER_PROBE_BACKOFF_MS[i]! - 5_000;
      expect(gate.evaluatePresence(baseSnap())).toEqual({ action: 'defer', delayMs: expectedRemaining });
      expect(gate.takeDeferredSignal('peer-1')).toEqual({ name: 'Mac Studio' });

      now += expectedRemaining;
    }

    expect(gate.evaluatePresence(baseSnap())).toEqual({ action: 'probe' });
    const finalToken = gate.beginProbe('peer-1')!;
    expect(gate.endProbe('peer-1', finalToken, 'granted')).toEqual({ accepted: true, scheduleDeferredMs: null });
    expect(gate.isRevoked('peer-1')).toBe(false);
  });

  it('coalesces a restore signal arriving while a probe is in flight into a single deferred retry', () => {
    let now = 1_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.evaluatePresence(baseSnap());
    gate.markRevoked('peer-1');

    expect(gate.evaluatePresence(baseSnap())).toEqual({ action: 'probe' });
    const token = gate.beginProbe('peer-1')!;
    expect(gate.evaluatePresence(baseSnap())).toEqual({ action: 'ignore' });
    expect(gate.endProbe('peer-1', token, 'denied')).toEqual({
      accepted: true,
      scheduleDeferredMs: REVOKED_PEER_PROBE_BACKOFF_MS[0],
    });
    expect(gate.takeDeferredSignal('peer-1')).toEqual({ name: 'Mac Studio' });
  });

  it('defers reconnect dumps without losing offline-restored peers and clears dump window on directory offline', () => {
    let now = 1_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.evaluatePresence(baseSnap());
    gate.markRevoked('peer-1');
    gate.onLinkReconnected(['peer-1']);

    now += 100;
    expect(gate.evaluatePresence(baseSnap({ busy: true }))).toEqual({
      action: 'defer',
      delayMs: REVOKED_PEER_PROBE_BACKOFF_MS[0],
    });
    expect(gate.takeDeferredSignal('peer-1')).toEqual({ name: 'Mac Studio' });

    gate.onLinkReconnected(['peer-1']);
    gate.observeDirectory({ deviceId: 'peer-1', online: false, remoteControlEnabled: true });
    expect(gate.takeDeferredSignal('peer-1')).toBeNull();
    now += 100;
    expect(gate.evaluatePresence(baseSnap({ busy: false }))).toEqual({ action: 'probe' });

    gate.onLinkReconnected(['peer-1']);
    now += REVOKED_PEER_RECONNECT_DUMP_WINDOW_MS + 1;
    expect(gate.evaluatePresence(baseSnap({ busy: false }))).toEqual({ action: 'probe' });
  });

  it('schedules bounded transient retries without advancing denial backoff and rejects stale probe tokens', () => {
    let now = 1_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.evaluatePresence(baseSnap());
    gate.markRevoked('peer-1');

    for (let i = 0; i < REVOKED_PEER_TRANSIENT_BACKOFF_MS.length; i++) {
      const token = gate.beginProbe('peer-1')!;
      expect(gate.endProbe('peer-1', token, 'transient')).toEqual({
        accepted: true,
        scheduleDeferredMs: REVOKED_PEER_TRANSIENT_BACKOFF_MS[i],
      });
      expect(gate.takeDeferredSignal('peer-1')).toEqual({ name: 'Mac Studio' });
      now += REVOKED_PEER_TRANSIENT_BACKOFF_MS[i]!;
    }

    const capped = gate.beginProbe('peer-1')!;
    expect(gate.endProbe('peer-1', capped, 'transient')).toEqual({
      accepted: true,
      scheduleDeferredMs: null,
    });
    expect(gate.takeDeferredSignal('peer-1')).toBeNull();

    now += REVOKED_PEER_TRANSIENT_BACKOFF_MS[REVOKED_PEER_TRANSIENT_BACKOFF_MS.length - 1]!;
    const second = gate.beginProbe('peer-1')!;
    gate.clearRevoked('peer-1');
    gate.markRevoked('peer-1');
    expect(gate.endProbe('peer-1', second, 'granted')).toEqual({ accepted: false, scheduleDeferredMs: null });
    expect(gate.isRevoked('peer-1')).toBe(true);
  });

  it('allows one initial directory verification for reload-hydrated revocations and consumes it once', () => {
    let now = 1_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.markRevoked('peer-1', 'Mac Studio', { verifyOnFirstOnlineDirectory: true });
    expect(gate.consumeInitialDirectoryVerify('peer-1', 'Mac Studio')).toEqual({ action: 'probe' });
    expect(gate.consumeInitialDirectoryVerify('peer-1', 'Mac Studio')).toEqual({ action: 'ignore' });

    gate.clearRevoked('peer-1');
    gate.markRevoked('peer-1', 'Mac Studio', { verifyOnFirstOnlineDirectory: true });
    gate.markRevoked('peer-1');
    expect(gate.consumeInitialDirectoryVerify('peer-1', 'Mac Studio')).toEqual({ action: 'ignore' });

    const abortGate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    abortGate.evaluatePresence(baseSnap());
    abortGate.markRevoked('peer-1');
    const aborted = abortGate.beginProbe('peer-1')!;
    expect(abortGate.endProbe('peer-1', aborted, 'aborted')).toEqual({ accepted: true, scheduleDeferredMs: null });
    expect(abortGate.evaluatePresence(baseSnap())).toEqual({ action: 'probe' });
  });

  it('preserves mid-probe deferred restore signals across markRevoked and preserves reconnect floor across flaky blips', () => {
    let now = 1_000;
    const gate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    gate.evaluatePresence(baseSnap());
    gate.markRevoked('peer-1');

    const token = gate.beginProbe('peer-1')!;
    expect(gate.evaluatePresence(baseSnap())).toEqual({ action: 'ignore' });
    gate.markRevoked('peer-1');
    expect(gate.endProbe('peer-1', token, 'denied')).toEqual({
      accepted: true,
      scheduleDeferredMs: REVOKED_PEER_PROBE_BACKOFF_MS[0],
    });
    gate.markRevoked('peer-1');
    expect(gate.takeDeferredSignal('peer-1')).toEqual({ name: 'Mac Studio' });

    const freshGate = createRevokedPeerPresenceGate({ now: () => now, jitter: fixedJitter });
    freshGate.evaluatePresence(baseSnap());
    freshGate.markRevoked('peer-1');
    freshGate.onLinkReconnected(['peer-1']);
    now += 100;
    expect(freshGate.evaluatePresence(baseSnap({ busy: true }))).toEqual({
      action: 'defer',
      delayMs: REVOKED_PEER_PROBE_BACKOFF_MS[0],
    });
    now += 5_000;
    freshGate.onLinkReconnected(['peer-1']);
    expect(freshGate.getDeferredDelayMs('peer-1')).toBe(REVOKED_PEER_PROBE_BACKOFF_MS[0] - 5_000);
  });
});
