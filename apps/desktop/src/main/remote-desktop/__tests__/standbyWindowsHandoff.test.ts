import assert from 'node:assert/strict';
import { it } from 'vitest';
import { RemoteDesktopViewerSession } from '@cindy/device-link';
import { createStandbyRemoteDesktopRouter, mergeStandbyCapabilities } from '../standbyRouting';

const handoff = { op: 'start', displayId: '1', handoff: 'req-1' };

function windowsRouter(busy = false) {
  const calls: string[] = [];
  const caps = {
    version: 1,
    enabled: true,
    canControl: true,
    platform: 'win32',
    displays: [{ id: '1', name: 'Main', width: 800, height: 600 }],
    handoffWindow: true,
  };
  const service = {
    isDesktopStandby: true,
    currentRemoteDesktop: busy ? { lease: 'existing', peer: 'other' } : null,
    desktopPermissions: async () => ({ capture: true, control: true }),
    requestDesktop: async (_peer: string, request: unknown) => {
      const { op } = request as { op: string };
      calls.push(op);
      return op === 'capabilities' ? caps : { lease: 'ordinary' };
    },
  };
  const router = createStandbyRemoteDesktopRouter({
    platform: () => 'win32',
    isAuthorized: (peer) => peer === 'viewer',
    getStandbyService: () => service,
    hasEmbeddedState: () => false,
    embeddedPeer: () => null,
    hasEmbeddedLease: () => false,
    requestEmbedded: async (peer) => {
      if (peer !== 'viewer') throw new Error('DESKTOP_DISABLED');
      calls.push('embedded');
      throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    },
    preflightHandoff: async () => {
      calls.push('preflight');
      throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    },
    preflightScreen: async () => assert.fail(),
    stopEmbeddedForTakeover: async () => assert.fail(),
    stopEmbeddedForCancel: async () => assert.fail(),
    onOverlaySync: () => assert.fail(),
  });
  return { ...router, caps, calls };
}

it('does not pass stale standby handoff support to a viewer connecting to Windows', async () => {
  const { route, calls, caps } = windowsRouter();
  const viewer = new RemoteDesktopViewerSession(
    <T,>(request: unknown) => route('viewer', request) as Promise<T>,
  );
  await assert.rejects(
    viewer.connect({ handoff: 'req-1', isCurrent: () => true }),
    /CHANNEL_NOT_ALLOWED/,
  );
  assert.equal(viewer.lease, null);
  assert.deepEqual(calls, ['capabilities']);
  assert.equal(caps.handoffWindow, true);
});

it('refuses Windows handoff before offering takeover or probing a running desktop', async () => {
  const { route, calls } = windowsRouter(true);
  for (const flags of [{}, { resume: true }, { takeover: true }]) {
    await assert.rejects(route('viewer', { ...handoff, ...flags }), /DESKTOP_HANDOFF_UNAVAILABLE/);
  }
  assert.deepEqual(calls, []);
});

it('keeps Windows handoff away from desktop providers and leaves ordinary starts available', async () => {
  const { route, calls } = windowsRouter();
  await assert.rejects(route('viewer', handoff), /DESKTOP_HANDOFF_UNAVAILABLE/);
  assert.deepEqual(calls, []);
  await route('viewer', { op: 'start', displayId: '1' });
  assert.deepEqual(calls, ['start']);
});

it('rejects a Windows media-channel handoff without opening an embedded provider', async () => {
  const { route, calls } = windowsRouter();
  await assert.rejects(route('viewer', handoff, 'media'), /DESKTOP_HANDOFF_UNAVAILABLE/);
  assert.deepEqual(calls, []);
});

it('preserves validation and authorization failures before Windows handoff rejection', async () => {
  const { route, calls } = windowsRouter();
  await assert.rejects(route('viewer', { ...handoff, handoff: '' }), /INVALID_REQUEST/);
  await assert.rejects(route('revoked', handoff), /DESKTOP_LEASE_EXPIRED/);
  await assert.rejects(route('revoked', handoff, 'media'), /DESKTOP_DISABLED/);
  assert.deepEqual(calls, []);
});

it('uses the local platform and preserves the existing Mac handoff and plugin screens', () => {
  const { caps } = windowsRouter();
  const stale = { ...caps, platform: 'darwin' };
  for (const source of [stale, { ...stale, enabled: false }, { ...stale, version: 2 }]) {
    const merged = mergeStandbyCapabilities(source, 'win32') as Partial<typeof caps>;
    assert.equal(merged.handoffWindow, undefined);
  }
  const windows = mergeStandbyCapabilities(stale, 'win32') as { liveScreens: boolean };
  const mac = mergeStandbyCapabilities({ ...stale, handoffWindow: false }, 'darwin') as typeof caps;
  assert.equal(windows.liveScreens, true);
  assert.equal(mac.handoffWindow, true);
});
