import { expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import {
  CHECK_INTERRUPTED,
  getRemoteDesktopProbeHub,
  remoteDesktopAvailabilityError,
  RETRYABLE_PROBE_REASONS,
} from '../remoteDesktopProbeCache';

it.each([
  new Error('[INTERNAL] CINDY_UPSTREAM_DISCONNECTED'),
  new Error("Error invoking remote method 'device-link:invoke': Error: [INTERNAL] CINDY_APP_UPGRADING"),
  { code: 'INTERNAL', message: 'CINDY_DAEMON_UPGRADING' },
  new Error('CINDY_UPSTREAM_DISCONNECTED'),
  new Error('[DEVICE_LINK_TIMEOUT] timed out'),
])('keeps a transient capability failure retryable through the probe cache: %s', async (error) => {
  const invoke = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce({
    version: 1, enabled: true, displays: [{ id: 'screen', width: 1280, height: 720 }],
  });
  const hub = getRemoteDesktopProbeHub({ invoke })!;
  const entry = await hub.probeCapabilities('peer', 'fingerprint');
  expect(invoke).toHaveBeenCalledWith('peer', REMOTE_DESKTOP_CHANNEL, [{ op: 'capabilities' }]);
  expect(hub.getCachedCapabilities('peer')?.reason).toBe(CHECK_INTERRUPTED);
  expect(RETRYABLE_PROBE_REASONS.has(entry.reason!)).toBe(true);
  expect(await hub.probeCapabilities('peer', 'fingerprint')).toBe(entry);
  expect(invoke).toHaveBeenCalledTimes(1);
  const retried = await hub.probeCapabilities('peer', 'fingerprint', { force: true });
  expect(retried.reason).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each([
  [new Error('[DEVICE_LINK_ACCESS_REVOKED] CINDY_UPSTREAM_DISCONNECTED'), 'remoteDesktop.accessRevoked'],
  [new Error('[DEVICE_LINK_CONTROL_DISABLED] CINDY_APP_UPGRADING'), 'remoteDesktop.shortcut.controlDisabled'],
  [new Error('[INTERNAL] mention CINDY_DAEMON_UPGRADING'), 'remoteDesktop.shortcut.checkFailed'],
  [new Error('[INTERNAL] CINDY_UPSTREAM_DISCONNECTED_ELSEWHERE'), 'remoteDesktop.shortcut.checkFailed'],
  [new Error('[CHANNEL_NOT_ALLOWED] unsupported'), 'remoteDesktop.upgrade'],
] as const)('keeps explicit refusals and unrelated messages out of probe retries: %s', (error, expected) => {
  const reason = remoteDesktopAvailabilityError(error);
  expect(reason).toBe(expected);
  expect(RETRYABLE_PROBE_REASONS.has(reason)).toBe(false);
});