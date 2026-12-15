import { describe, expect, it, vi } from 'vitest';

vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugEnabled: () => false, mobileDebugLog: vi.fn() }));

import {
  createDiagnosticLimiter,
  createHomeFlapDiagnostics,
  describeDeviceOpenability,
  describeDirectoryMergeRow,
  deviceOpenBlocker,
  shortDeviceId,
} from './homeFlapDiagnostics';
import { describeCompanionDiscoveryFailure, logHomeDeviceStates, logHomeGroupRemoved } from '@/session/homeFlapDiagnosticsLog';

const LONG_ID = 'a1b2c3d45f2a9c0b11d4e6f7a8b9c0d1e2f30415263748596a7b8c9d0e1f2a3b';

function recorder(now: { value: number }) {
  const writes: Array<{ level: string; scope: string; message: string; payload: Record<string, unknown> }> = [];
  const diagnostics = createHomeFlapDiagnostics({
    enabled: () => true,
    now: () => now.value,
    write: (level, scope, message, payload) => { writes.push({ level, scope, message, payload }); },
  });
  return { writes, diagnostics };
}

describe('home flap diagnostics limiter', () => {
  it('drops repeats inside the window and reports how many were dropped on the next record', () => {
    const now = { value: 0 };
    const limiter = createDiagnosticLimiter({ windowMs: 1_000, maxPerWindow: 10, now: () => now.value });
    expect(limiter.admit('presence:a1b2c3d4', 'a')).toEqual({ emit: true, suppressed: 0 });
    now.value = 100;
    expect(limiter.admit('presence:a1b2c3d4', 'a').emit).toBe(false);
    now.value = 200;
    expect(limiter.admit('presence:a1b2c3d4', 'a').emit).toBe(false);
    now.value = 300;
    expect(limiter.admit('presence:a1b2c3d4', 'b')).toEqual({ emit: true, suppressed: 2 });
    now.value = 1_400;
    expect(limiter.admit('presence:a1b2c3d4', 'b')).toEqual({ emit: true, suppressed: 0 });
  });

  it('caps a flapping key per window but lets other keys through', () => {
    const now = { value: 0 };
    const limiter = createDiagnosticLimiter({ windowMs: 1_000, maxPerWindow: 3, now: () => now.value });
    const emitted = Array.from({ length: 10 }, (_, index) => {
      now.value = index * 10;
      return limiter.admit('presence:a1b2c3d4', index % 2 === 0 ? 'off' : 'on').emit;
    });
    expect(emitted.filter(Boolean)).toHaveLength(3);
    expect(limiter.admit('presence:e5f6a7b8', 'off').emit).toBe(true);
    now.value = 1_000;
    expect(limiter.admit('presence:a1b2c3d4', 'on')).toEqual({ emit: true, suppressed: 7 });
  });

  it('keeps a bounded number of keys', () => {
    const limiter = createDiagnosticLimiter({ windowMs: 1_000, maxPerWindow: 1, maxKeys: 2, now: () => 0 });
    limiter.admit('a', 'x');
    limiter.admit('b', 'x');
    limiter.admit('c', 'x');
    expect(limiter.admit('a', 'x').emit).toBe(true);
    expect(limiter.admit('c', 'x').emit).toBe(false);
  });
});

describe('home flap diagnostics records', () => {
  it('writes nothing and remembers nothing while debug recording is off', () => {
    const write = vi.fn();
    const build = vi.fn(() => ({}));
    const diagnostics = createHomeFlapDiagnostics({ enabled: () => false, write });
    diagnostics.log('k', 's', 'info', 'device-link', 'm', build);
    diagnostics.noteAvailability(LONG_ID, 'relay-push', false);
    expect(write).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(diagnostics.latestAvailability()).toBeNull();
  });

  it('names the field that keeps a computer closed, in access-state order', () => {
    const device = { online: true, remoteControlEnabled: true, app: 'cindy', platform: 'win32' };
    expect(deviceOpenBlocker({ device, state: 'ready', canOpen: true })).toBe('none');
    expect(deviceOpenBlocker({ device: { ...device, online: false, remoteControlEnabled: false }, state: 'offline', canOpen: false }))
      .toBe('online=false');
    expect(deviceOpenBlocker({ device: { ...device, remoteControlEnabled: false }, state: 'remote_disabled', canOpen: false }))
      .toBe('remoteControlEnabled=false');
    expect(deviceOpenBlocker({ device: { ...device, app: 'cindycn' }, state: 'ready', canOpen: false })).toBe('app');
    expect(deviceOpenBlocker({ device, state: 'access_revoked', canOpen: false })).toBe('revoked');
    expect(describeDeviceOpenability({ device: { ...device, deviceId: LONG_ID, remoteControlEnabled: false }, state: 'remote_disabled', canOpen: false }))
      .toBe('a1b2c3d4 remote_disabled closed by remoteControlEnabled=false');
  });

  it('shows the directory values next to the merged values with only an 8-character device ID', () => {
    expect(shortDeviceId(LONG_ID)).toBe('a1b2c3d4');
    expect(describeDirectoryMergeRow({
      deviceId: LONG_ID, branch: 'fresh-presence', directoryOnline: true, directoryRemoteControl: true,
      online: true, remoteControlEnabled: false,
    })).toBe('a1b2c3d4 dir=11 fresh-presence=10');
  });

  it('logs home device states once per distinct snapshot and tags removals with the last availability cause', () => {
    const now = { value: 10_000 };
    const { writes, diagnostics } = recorder(now);
    const rows = [
      { device: { deviceId: LONG_ID, online: true, remoteControlEnabled: false, app: 'cindy', platform: 'win32' }, state: 'remote_disabled' as const, canOpen: false },
      { device: { deviceId: 'e5f6a7b80000', online: true, remoteControlEnabled: true, app: 'cindy', platform: 'win32' }, state: 'ready' as const, canOpen: true },
    ];
    const meta = { stale: false, complete: true, syncDeviceIds: new Set<string>() };
    logHomeDeviceStates(rows, meta, diagnostics);
    logHomeDeviceStates(rows, meta, diagnostics);
    diagnostics.noteAvailability(LONG_ID, 'direct-path-closed', false, true);
    now.value = 10_250;
    logHomeGroupRemoved(LONG_ID, 'hard:remote_disabled', diagnostics);
    expect(writes).toEqual([
      { level: 'info', scope: 'recovery', message: 'home device states', payload: {
        directory: 'complete',
        devices: ['a1b2c3d4 remote_disabled closed by remoteControlEnabled=false', 'e5f6a7b8 ready open unsynced'],
      } },
      { level: 'warn', scope: 'recovery', message: 'home group removed', payload: {
        d: 'a1b2c3d4', reason: 'hard:remote_disabled',
        lastAvailability: { d: 'a1b2c3d4', source: 'direct-path-closed', available: false, retainedPeerSynthetic: true, agoMs: 250 },
      } },
    ]);
    expect(JSON.stringify(writes)).not.toContain(LONG_ID);
  });

  it('separates a cancelled companion discovery run from a failed directory read', () => {
    const now = { value: 5_000 };
    const { diagnostics } = recorder(now);
    diagnostics.noteAvailability(LONG_ID, 'device-directory', false);
    now.value = 5_400;
    expect(describeCompanionDiscoveryFailure(new Error('Remote sync superseded'), { superseded: true, stage: 'directory', status: 'online' }, diagnostics))
      .toEqual({ reason: 'superseded', stage: 'directory', lastAvailability: { d: 'a1b2c3d4', source: 'device-directory', available: false, agoMs: 400 } });
    expect(describeCompanionDiscoveryFailure(Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' }), { superseded: false, stage: 'directory', status: 'online' }, diagnostics))
      .toEqual({ reason: 'directory-failed', error: 'REQUEST_TIMEOUT' });
    expect(describeCompanionDiscoveryFailure(new Error('offline'), { superseded: false, stage: 'connection', status: 'connecting' }, diagnostics))
      .toEqual({ reason: 'host-offline', status: 'connecting' });
  });
});
