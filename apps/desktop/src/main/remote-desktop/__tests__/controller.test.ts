import { describe, expect, it, vi } from 'vitest';
import { RemoteDesktopController, type DesktopControllerDeps } from '../controller';
import { DesktopFileHost } from '../desktopFilesTransportCore';
import { enumerateDesktopSources } from '../captureSource';
import type { RemoteDesktopIceReply, RemoteDesktopLease } from '@cindy/device-link';
import { createHash } from 'node:crypto';

const diagnosticWarn = vi.hoisted(() => vi.fn());
const diagnosticLog = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: diagnosticLog, warn: diagnosticWarn }),
}));

it('only offers files on capable hosts and binds transfers to the current controller', async () => {
  const { controller, deps, start, revoke } = harness();
  const caps = () => controller.request('phone', { op: 'capabilities' });
  expect(await caps()).not.toHaveProperty('desktopFiles');
  const clipboard = vi.fn(async () => ({ version: '1', paths: [] }));
  deps.files = new DesktopFileHost(clipboard);
  expect(await caps()).toMatchObject({ desktopFiles: true, desktopFileStream: true, desktopFileDirect: true });
  const { lease } = await start();
  const begin = { op: 'desktopFiles', lease, action: 'begin', entries: [{ path: 'f', size: 2 }] } as const;
  const request = () => controller.request('phone', { ...begin, entries: [...begin.entries] });
  await expect(request()).rejects.toThrow('DESKTOP_VIEW_ONLY');
  await controller.request('phone', { op: 'control', lease, enabled: true });
  const extended = { ...begin, stream: true, direct: true, point: { x: 0, y: 0 }, entries: [...begin.entries] };
  await expect(controller.request('phone', extended)).rejects.toThrow('DESKTOP_FILE_DIRECT_REQUIRED');
  deps.directFiles = peer => peer === 'phone';
  await expect(controller.request('phone', extended)).rejects.toThrow('DESKTOP_DROP_TARGET');
  expect(clipboard).not.toHaveBeenCalled();
  const { id } = await request() as { id: string };
  expect(clipboard).toHaveBeenCalledTimes(1);
  const abort = () => controller.request('phone', { op: 'desktopFiles', action: 'cancel', id, lease });
  await controller.request('phone', { op: 'control', lease, enabled: false });
  await expect(abort()).rejects.toThrow('DESKTOP_VIEW_ONLY');
  await controller.request('phone', { op: 'control', lease, enabled: true });
  await expect(abort()).rejects.toThrow('CLIPBOARD_EXPIRED');
  revoke();
  await expect(request()).rejects.toThrow();
  expect(clipboard).toHaveBeenCalledTimes(1);
});

function harness() {
  let now = 1000;
  let allowed = true;
  const deps: DesktopControllerDeps = {
    authorized: () => allowed,
    now: () => now,
    capabilities: async () => ({
      version: 1,
      enabled: allowed,
      canControl: true,
      platform: 'darwin',
      displays: [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
    }),
    frame: vi.fn(async () => 'jpeg'),
    startInput: vi.fn(async () => {}),
    input: vi.fn(),
    stopInput: vi.fn(),
    stopVideo: vi.fn(),
    offer: vi.fn(async () => 'answer'),
    changed: vi.fn(),
  };
  const controller = new RemoteDesktopController(deps);
  return {
    controller,
    deps,
    advance: (ms: number) => {
      now += ms;
    },
    revoke: () => {
      allowed = false;
    },
    start: async () =>
      controller.request('phone', { op: 'start', displayId: '1' }) as Promise<RemoteDesktopLease>,
  };
}
function multiDisplayHarness() {
  const context = harness();
  const { deps } = context;
  const capabilities = deps.capabilities;
  const second = { id: '2', name: 'Built-in', width: 1736, height: 1133 };
  deps.capabilities = async () => {
    const caps = await capabilities();
    return { ...caps, displays: [...caps.displays, second] };
  };
  const adapter = {
    notify: vi.fn(),
    switchInput: vi.fn(async () => true),
    moveHere: vi.fn(async () => true),
  };
  deps.windowDisplay = adapter;
  deps.pauseVideo = vi.fn(() => true);
  deps.resumeVideo = vi.fn(async () => true);
  deps.stopPrivacyScreen = vi.fn();
  const click = (lease: string, sequence: number) =>
    context.controller.request('phone', {
      op: 'input', lease, sequence,
      events: [{ kind: 'button', button: 0, x: 0.5, y: 0.9, down: false }],
    });
  return { ...context, adapter, second, click };
}

it('follows a remote click on the same lease without dropping privacy or moving a window', async () => {
  const { controller, deps, start, click, adapter, second } = multiDisplayHarness();
  await expect(controller.request('phone', { op: 'capabilities' })).resolves.toMatchObject({
    windowDisplay: true,
  });
  const { lease } = await start();
  await controller.request('phone', { op: 'control', lease, enabled: true });
  vi.mocked(deps.stopVideo).mockClear();
  vi.mocked(deps.stopPrivacyScreen!).mockClear();
  controller.windowFocused('2', 1);
  expect(adapter.notify).not.toHaveBeenCalled();
  await click(lease, 1);
  expect(deps.input).toHaveBeenCalledWith(expect.any(Array), 1);
  controller.windowFocused('2', 1);
  const hint = { id: '2', serial: 1 };
  expect(adapter.notify).toHaveBeenCalledWith(lease, hint);
  await expect(controller.request('phone', { op: 'heartbeat', lease })).resolves.toMatchObject({
    controlling: true, windowDisplay: hint,
  });
  const request = { op: 'switchDisplay', lease, displayId: '2', serial: 1 };
  await expect(controller.request('phone', request)).resolves.toEqual({
    lease, display: second, controlling: true, videoKept: true,
  });
  expect(adapter.switchInput).toHaveBeenCalledWith('2');
  expect(deps.resumeVideo).toHaveBeenCalledWith(second);
  expect(deps.stopVideo).not.toHaveBeenCalled();
  expect(deps.stopPrivacyScreen).not.toHaveBeenCalled();
  expect(adapter.moveHere).not.toHaveBeenCalled();
  await expect(controller.request('phone', request)).resolves.toBeNull();
  await expect(controller.request('phone', { op: 'moveWindowHere', lease })).resolves.toEqual({
    moved: true,
  });
  expect(adapter.moveHere).toHaveBeenCalledWith('2');
});

it('switches displays in place via switchInput without windowDisplay on non-mac multi-display hosts', async () => {
  const context = harness();
  const { deps } = context;
  const second = { id: '2', name: 'Right', width: 2560, height: 1440 };
  const baseCaps = deps.capabilities;
  deps.capabilities = async () => ({
    ...(await baseCaps()),
    displays: [...(await baseCaps()).displays, second],
  });
  deps.multiDisplay = true;
  deps.switchInput = vi.fn(async () => true);
  deps.pauseVideo = vi.fn(() => true);
  deps.resumeVideo = vi.fn(async () => true);
  const { lease } = await context.start();
  await context.controller.request('phone', { op: 'control', lease, enabled: true });
  vi.mocked(deps.stopVideo).mockClear();

  await expect(
    context.controller.request('phone', { op: 'switchDisplay', lease, displayId: '2', serial: 1 }),
  ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');

  await expect(
    context.controller.request('phone', { op: 'switchDisplay', lease, displayId: '2' }),
  ).resolves.toEqual({
    lease,
    display: second,
    controlling: true,
    videoKept: true,
  });
  expect(deps.switchInput).toHaveBeenCalledWith('2', lease);
  expect(deps.pauseVideo).toHaveBeenCalledWith(lease);
  expect(deps.resumeVideo).toHaveBeenCalledWith(second, lease);
  expect(deps.stopVideo).not.toHaveBeenCalled();
});

it('keeps the original display and lease when input refuses a switch before changing screens', async () => {
  const { controller, deps, start, adapter, second } = multiDisplayHarness();
  const { lease } = await start();
  await controller.request('phone', { op: 'control', lease, enabled: true });
  vi.mocked(deps.stopPrivacyScreen!).mockClear();
  await expect(controller.request('phone', { op: 'switchDisplay', lease, displayId: 'unplugged' }))
    .rejects.toThrow('DESKTOP_DISPLAY_BUSY');
  expect(adapter.switchInput).not.toHaveBeenCalled();
  adapter.switchInput.mockResolvedValueOnce(false);
  const request = { op: 'switchDisplay', lease, displayId: '2' };
  await expect(controller.request('phone', request)).rejects.toThrow('DESKTOP_DISPLAY_BUSY');
  expect(controller.hasLease(lease)).toBe(true);
  await expect(controller.request('phone', { op: 'heartbeat', lease })).resolves.toMatchObject({
    controlling: true,
  });
  await controller.request('phone', { op: 'frame', lease });
  expect(deps.frame).toHaveBeenCalledWith('1', undefined, lease);
  expect(deps.pauseVideo).not.toHaveBeenCalled();
  expect(deps.stopPrivacyScreen).not.toHaveBeenCalled();
  await expect(controller.request('phone', request)).resolves.toMatchObject({ lease, display: second });
});

it('stops the lease if the input adapter cannot confirm which screen is active', async () => {
  const { controller, start, adapter } = multiDisplayHarness();
  const { lease } = await start();
  await controller.request('phone', { op: 'control', lease, enabled: true });
  adapter.switchInput.mockRejectedValueOnce(new Error('switch interrupted'));
  await expect(controller.request('phone', { op: 'switchDisplay', lease, displayId: '2' }))
    .rejects.toThrow('switch interrupted');
  expect(controller.hasLease(lease)).toBe(false);
});

it('rejects stale focus hints after more input, a timeout or a control change', async () => {
  const { controller, start, click, adapter, advance } = multiDisplayHarness();
  const { lease } = await start();
  const request = { op: 'switchDisplay', lease, displayId: '2', serial: 1 };
  await expect(controller.request('phone', request)).rejects.toThrow('DESKTOP_VIEW_ONLY');
  await expect(controller.request('phone', { op: 'moveWindowHere', lease })).rejects.toThrow('DESKTOP_VIEW_ONLY');
  await controller.request('phone', { op: 'control', lease, enabled: true });
  await click(lease, 1);
  controller.windowFocused('2', 1);
  await click(lease, 2);
  controller.windowFocused('2', 1);
  await expect(controller.request('phone', request)).resolves.toBeNull();
  controller.windowFocused('2', 2);
  advance(5001);
  await expect(controller.request('phone', { ...request, serial: 2 })).resolves.toBeNull();
  await click(lease, 3);
  controller.windowFocused('2', 3);
  await controller.request('phone', { op: 'control', lease, enabled: false });
  await controller.request('phone', { op: 'control', lease, enabled: true });
  await expect(controller.request('phone', { ...request, serial: 3 })).resolves.toBeNull();
  expect(adapter.switchInput).not.toHaveBeenCalled();
  expect(adapter.moveHere).not.toHaveBeenCalled();
});

it('uses only the authorized lease owner for the video ICE context', async () => {
  const h = harness();
  const { lease } = await h.start();
  const offer = { op: 'offer', lease, attemptId: 'attempt', sdp: 'offer', iceRegion: 'east', iceRoute: 'relay', peerDeviceId: 'untrusted' };
  await expect(h.controller.request('other', offer)).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(h.deps.offer).not.toHaveBeenCalled();
  await expect(h.controller.request('phone', offer)).resolves.toEqual({ sdp: 'answer' });
  expect(h.deps.offer).toHaveBeenCalledWith(expect.any(Object), 'offer', undefined, undefined, 'attempt', { peerDeviceId: 'phone', region: 'east', route: 'relay' });
});

it('records bounded received heartbeats and the unchanged expiration deadline without lease secrets', async () => {
  diagnosticLog.mockClear();
  const h = harness();
  const { lease } = await h.start();
  for (let i = 0; i < 10; i++) {
    h.advance(3000);
    await h.controller.request('phone', { op: 'heartbeat', lease });
  }
  expect(diagnosticLog).not.toHaveBeenCalled();
  h.advance(11999);
  expect(h.controller.state).not.toBeNull();
  h.advance(1);
  expect(h.controller.state).toBeNull();
  expect(diagnosticLog).toHaveBeenCalledOnce();
  const data = diagnosticLog.mock.calls[0][1];
  expect(data).toMatchObject({
    reason: 'heartbeat-expired',
    at: 43000,
    startedAt: 1000,
    expiresAt: 43000,
    session: createHash('sha256').update(lease).digest('hex').slice(0, 16),
  });
  expect(data.heartbeats).toHaveLength(8);
  expect(data.heartbeats[0]).toEqual({ receivedAt: 10000, result: 'request-accepted' });
  expect(JSON.stringify(data)).not.toContain(lease);
  expect(JSON.stringify(data)).not.toContain('phone');
});

it.each([
  'peer-offline',
  'signaling-lost',
  'authorization-lost',
  'authentication-changed',
  'remote-stop',
  'resume-replaced',
  'takeover',
] as const)('identifies %s at the existing stop boundary', async (reason) => {
  diagnosticLog.mockClear();
  const h = harness();
  let authentication = 'original';
  h.deps.authenticationSession = () => authentication;
  const { lease } = await h.start();
  h.controller.signalingLost('unrelated');
  expect(diagnosticLog).not.toHaveBeenCalled();
  if (reason === 'peer-offline') h.controller.signalingLost('phone');
  else if (reason === 'signaling-lost') h.controller.signalingLost();
  else if (reason === 'authorization-lost') {
    h.revoke();
    h.controller.tick();
  } else if (reason === 'authentication-changed') {
    authentication = 'replacement';
    h.controller.tick();
  } else if (reason === 'remote-stop') await h.controller.request('phone', { op: 'stop', lease });
  else
    await h.controller.request(reason === 'takeover' ? 'other' : 'phone', {
      op: 'start',
      displayId: '1',
      ...(reason === 'takeover' ? { takeover: true } : { resume: true }),
    });
  expect(diagnosticLog).toHaveBeenCalledOnce();
  expect(diagnosticLog.mock.calls[0][1].reason).toBe(reason);
});

it.each(['stopInput', 'stopVideo'] as const)(
  'publishes the retired lease even when %s fails during remote stop',
  async (step) => {
    const h = harness();
    const observed: (string | null)[] = [];
    h.deps.changed = () => observed.push(h.controller.leaseId);
    const { lease } = await h.start();
    const failure = new Error('native cleanup failed');
    vi.mocked(h.deps[step]).mockImplementationOnce(() => {
      throw failure;
    });
    await expect(h.controller.request('phone', { op: 'stop', lease })).rejects.toBe(failure);
    expect(observed).toEqual([lease, null]);
  },
);

it('preserves both failures when cleanup and the retirement notification throw', async () => {
  const h = harness();
  const { lease } = await h.start();
  const cleanupError = new Error('capture failed');
  const notificationError = new Error('notification failed');
  h.deps.stopVideo = () => { throw cleanupError; };
  h.deps.changed = () => { throw notificationError; };
  await expect(h.controller.request('phone', { op: 'stop', lease })).rejects.toMatchObject({
    name: 'AggregateError',
    errors: [cleanupError, notificationError],
  });
});

it('publishes lease retirement before pending cleanup can overlap a new lease', async () => {
  const h = harness();
  const observed: (string | null)[] = [];
  h.deps.changed = () => observed.push(h.controller.leaseId);
  const first = await h.start();
  let finish!: () => void;
  h.deps.stopHostMute = () => new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stopping = h.controller.request('phone', { op: 'stop', lease: first.lease });
  const nextStart = h.start();
  await Promise.resolve();
  await Promise.resolve();
  expect(observed).toEqual([first.lease, null]);
  expect(h.controller.leaseId).toBeNull();
  finish();
  const next = await nextStart;
  await stopping;
  expect(observed).toEqual([first.lease, null, next.lease]);
  expect(h.controller.leaseId).toBe(next.lease);
});

it('keeps the original stop reason through lock completion and tolerates a failed logger', async () => {
  diagnosticLog.mockClear();
  const h = harness();
  let finish!: () => void;
  h.deps.lockScreen = () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  const { lease } = await h.start();
  await h.controller.request('phone', { op: 'heartbeat', lease, lockOnExit: true });
  diagnosticLog.mockImplementationOnce(() => {
    throw new Error('logger unavailable');
  });
  const stopped = h.controller.stop(undefined, undefined, 'capture-exited');
  await Promise.resolve();
  h.controller.signalingLost();
  finish();
  await stopped;
  expect(h.controller.state).toBeNull();
  expect(diagnosticLog).toHaveBeenCalledOnce();
  expect(diagnosticLog.mock.calls[0][1].reason).toBe('capture-exited');
  expect(h.deps.stopVideo).toHaveBeenCalled();
});

it('finishes native host setup before exposing a lease or allocating temporary displays', async () => {
  const h = harness();
  let done!: () => void;
  h.deps.prepare = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        done = resolve;
      }),
  );
  const starting = h.start();
  await Promise.resolve();
  expect(h.controller.state).toBeNull();
  done();
  const lease = await starting;
  expect(lease.controlling).toBe(false);
  await h.controller.request('phone', { op: 'start', displayId: '1', resume: true });
  expect(h.deps.prepare).toHaveBeenCalledOnce();
});
it('does not allocate a lease after host setup was cancelled', async () => {
  const h = harness();
  let done!: () => void;
  let current!: () => boolean;
  h.deps.prepare = (check) => {
    current = check;
    return new Promise<void>((resolve) => {
      done = resolve;
    });
  };
  const starting = h.start();
  await Promise.resolve();
  await h.controller.stop();
  expect(current()).toBe(false);
  done();
  await expect(starting).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(h.controller.state).toBeNull();
});
describe('remote desktop authority and lifecycle', () => {
  it.each(['unconfirmed', 'rejected', 'revoked'] as const)(
    'does not inspect the desktop after %s input', async (reason) => {
      const h = harness();
      h.deps.editableAvailable = async () => true;
      h.deps.editableAt = vi.fn(async () => true);
      h.deps.input = () => {
        if (reason === 'unconfirmed') return;
        if (reason === 'rejected') return Promise.reject(new Error('failed'));
        return Promise.resolve(true);
      };
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      h.controller.input(lease, 1, [{ kind: 'button', button: 0, down: false, x: 0.4, y: 0.8 }]);
      const result = h.controller.request('phone', { op: 'editableClick', lease, sequence: 1 });
      if (reason === 'revoked') {
        h.revoke();
        await expect(result).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      } else {
        expect(await result).toEqual({ editable: false });
      }
      expect(h.deps.editableAt).not.toHaveBeenCalled();
    },
  );
  it('forgets the last click even when the next batch throws before delivery', async () => {
    const h = harness();
    h.deps.editableAt = vi.fn(async () => true);
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    h.controller.input(lease, 1, [{ kind: 'button', button: 0, down: false, x: 0.4, y: 0.8 }]);
    h.deps.input = () => { throw new Error('unavailable'); };
    expect(() => h.controller.input(lease, 2, [{ kind: 'release' }])).toThrow('unavailable');
    expect(await h.controller.request('phone', { op: 'editableClick', lease, sequence: 2 }))
      .toEqual({ editable: false });
    expect(h.deps.editableAt).not.toHaveBeenCalled();
  });
  it('probes a delivered left click once and drops the result after new input', async () => {
    const h = harness();
    let resolve!: (value: boolean) => void;
    h.deps.editableAt = vi.fn(() => new Promise<boolean>((done) => { resolve = done; }));
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    h.controller.input(lease, 1, [{ kind: 'button', button: 0, down: false, x: 0.4, y: 0.8 }]);
    const query = { op: 'editableClick', lease, sequence: 1 };
    const first = h.controller.request('phone', query);
    expect(await h.controller.request('phone', query)).toEqual({ editable: false });
    await Promise.resolve();
    expect(h.deps.editableAt).toHaveBeenCalledExactlyOnceWith('1', 0.4, 0.8);
    h.controller.input(lease, 2, [{ kind: 'move', x: 0.5, y: 0.8 }]);
    resolve(true);
    expect(await first).toEqual({ editable: false });
  });
  it.each(['delivered', 'failed', 'new-input', 'stopped'] as const)(
    'waits for click delivery and rejects stale detection (%s)', async (outcome) => {
      const h = harness();
      let deliver!: (ok: boolean) => void;
      h.deps.input = () => new Promise<boolean>(resolve => { deliver = resolve; });
      h.deps.editableAt = vi.fn(async () => true);
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      h.controller.input(lease, 1, [{ kind: 'button', button: 0, down: false, x: 0.4, y: 0.8 }]);
      const result = h.controller.request('phone', { op: 'editableClick', lease, sequence: 1 });
      await Promise.resolve();
      expect(h.deps.editableAt).not.toHaveBeenCalled();
      const finish = deliver;
      if (outcome === 'new-input')
        h.controller.input(lease, 2, [{ kind: 'move', x: 0.5, y: 0.8 }]);
      if (outcome === 'stopped') await h.controller.stop();
      finish(outcome !== 'failed');
      expect(await result).toEqual({ editable: outcome === 'delivered' });
      expect(h.deps.editableAt).toHaveBeenCalledTimes(outcome === 'delivered' ? 1 : 0);
    },
  );
  it.each(['stop', 'stopAndRestore'] as const)(
    'keeps %s pending until audio restoration finishes',
    async (method) => {
      const h = harness();
      await h.start();
      let finish!: () => void;
      h.deps.stopHostMute = () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        });
      let settled = false;
      const stopped = h.controller[method]().then(() => {
        settled = true;
      });
      expect(h.controller.state).toBeNull();
      expect(h.deps.stopInput).toHaveBeenCalledOnce();
      await Promise.resolve();
      expect(settled).toBe(false);
      finish();
      await stopped;
      expect(settled).toBe(true);
    },
  );
  it.each([false, true])(
    'clears safety before a temporary resolution change, interrupted=%s',
    async (interrupted) => {
      const h = harness();
      h.deps.displayModes = vi.fn(async () => [
        { id: '1', width: 1920, height: 1080, current: true },
        { id: '2', width: 3840, height: 2160, current: false },
      ]);
      h.deps.resolution = vi.fn(async (_display, _mode, before) => before());
      h.deps.stopPrivacyScreen = vi.fn();
      let finish!: () => void;
      const safety = new Promise<void>((resolve) => {
        finish = resolve;
      });
      h.deps.stopHostMute = vi.fn(() => safety);
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      const pending = h.controller.request('phone', {
        op: 'resolution',
        lease,
        modeId: '2',
        temporary: true,
      });
      const rejected = interrupted
        ? expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED')
        : undefined;
      expect(h.deps.stopInput).toHaveBeenCalled();
      expect(h.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
      expect(h.deps.displayModes).not.toHaveBeenCalled();
      if (interrupted) void h.controller.stop();
      finish();
      if (interrupted) {
        await rejected;
        expect(h.deps.resolution).not.toHaveBeenCalled();
      } else {
        await pending;
        expect(h.deps.resolution).toHaveBeenCalledOnce();
      }
    },
  );
  it('keeps only a live view-only presentation across signaling loss', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
    h.controller.signalingLost('other-phone');
    h.controller.signalingLost('phone');
    h.controller.signalingLost();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    for (let i = 0; i < 10; i++) {
      h.advance(10_000);
      h.controller.viewHeartbeat(lease);
      h.controller.tick();
    }
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    h.advance(12_000);
    h.controller.tick();
    expect(h.deps.stopVideo).toHaveBeenCalledOnce();
  });

  it.each([10_000, 40_000])('retains active media across %d ms of signaling loss', async (duration) => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    for (let elapsed = 0; elapsed < duration; elapsed += 2_000) {
      await h.controller.request('phone', { op: 'heartbeat', lease }, 'media');
      h.controller.signalingLost('phone');
      h.controller.signalingLost();
      expect(h.deps.stopVideo).not.toHaveBeenCalled();
      h.advance(2_000);
    }
    for (let i = 0; i < 6; i++) {
      h.advance(2_000);
      h.controller.viewHeartbeat(lease);
    }
    expect(h.deps.stopVideo).toHaveBeenCalledOnce();
  });

  it.each(['expired', 'revoked', 'wrong-owner', 'old-lease'] as const)(
    'rejects %s media heartbeats before recording any continuity proof', async (reason) => {
      const h = harness();
      const { lease } = await h.start();
      if (reason === 'expired') h.advance(12_000);
      if (reason === 'revoked') h.revoke();
      await expect(h.controller.request(reason === 'wrong-owner' ? 'other' : 'phone', {
        op: 'heartbeat', lease: reason === 'old-lease' ? 'old' : lease,
      }, 'media')).rejects.toThrow();
      h.controller.signalingLost('phone');
      expect(h.deps.stopVideo).toHaveBeenCalled();
    },
  );

  it.each(['revoke', 'stop'] as const)('ends retained foreground media on explicit %s', async (reason) => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', { op: 'heartbeat', lease }, 'media');
    h.controller.signalingLost('phone');
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    if (reason === 'revoke') {
      h.revoke();
      h.controller.viewHeartbeat(lease);
    } else await h.controller.request('phone', { op: 'stop', lease });
    expect(h.deps.stopVideo).toHaveBeenCalledOnce();
  });

  it('does not preserve unproven foreground media or revoked presentations when signaling disappears', async () => {
    const foreground = harness();
    const { lease } = await foreground.start();
    await foreground.controller.request('phone', { op: 'control', lease, enabled: true });
    await foreground.controller.request('phone', { op: 'heartbeat', lease, source: 'media' });
    foreground.controller.signalingLost('phone');
    expect(foreground.deps.stopVideo).toHaveBeenCalledOnce();
    const revoked = harness();
    const presentation = await revoked.start();
    await revoked.controller.request('phone', {
      op: 'presentation',
      lease: presentation.lease,
      enabled: true,
    });
    revoked.revoke();
    revoked.controller.signalingLost('phone');
    revoked.controller.viewHeartbeat(presentation.lease);
    expect(revoked.deps.stopVideo).toHaveBeenCalled();
  });

  it('explicit disconnect still stops a presentation after signaling loss', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
    h.controller.signalingLost('phone');
    h.controller.stopByUser();
    h.controller.viewHeartbeat(lease);
    expect(h.deps.stopVideo).toHaveBeenCalledOnce();
    await expect(h.controller.request('phone', { op: 'heartbeat', lease })).rejects.toThrow(
      'DESKTOP_STOPPED',
    );
  });
  it('does not publish selected geometry or resume control before it is observed', async () => {
    const h = harness();
    h.deps.displayModes = async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 3840, height: 2160, current: false },
    ];
    let projected!: () => void;
    h.deps.resolution = vi.fn(async (_display, _mode, beforeChange, expected) => {
      beforeChange();
      expect(expected).toMatchObject({ width: 3840, height: 2160 });
      await new Promise<void>((resolve) => {
        projected = resolve;
      });
      beforeChange();
    });
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    const settled = vi.fn();
    const changing = h.controller
      .request('phone', {
        op: 'resolution',
        lease,
        modeId: '2',
        temporary: true,
      })
      .then(settled);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(projected).toBeTypeOf('function');
    expect(settled).not.toHaveBeenCalled();
    await expect(
      h.controller.request('phone', { op: 'control', lease, enabled: true }),
    ).rejects.toThrow();
    projected();
    await changing;
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({
        controlling: false,
        display: expect.objectContaining({ width: 3840, height: 2160 }),
      }),
    );
  });

  it('keeps shutdown pending until resolution restoration finishes', async () => {
    const h = harness();
    h.deps.displayModes = async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 3840, height: 2160, current: false },
    ];
    h.deps.resolution = async (_display, _mode, beforeChange) => beforeChange();
    let finish!: () => void;
    h.deps.restoreResolution = vi.fn(async (_display, _mode, beforeChange) => {
      beforeChange();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', { op: 'resolution', lease, modeId: '2', temporary: true });
    const settled = vi.fn();
    const quitting = h.controller.stopAndRestore().then(settled);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(h.controller.state).toBeNull();
    expect(settled).not.toHaveBeenCalled();
    expect(h.deps.restoreResolution).toHaveBeenCalledWith(
      '1',
      '1',
      expect.any(Function),
      expect.objectContaining({ width: 1920, height: 1080 }),
    );
    finish();
    await quitting;
    expect(settled).toHaveBeenCalledOnce();
    expect(h.deps.restoreResolution).toHaveBeenCalledOnce();
  });
  it.each([false, true])(
    'awaits display restoration after a pending shutdown lock, failed=%s',
    async (failed) => {
      const h = harness();
      let finishLock!: () => void;
      h.deps.lockScreen = vi.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            finishLock = () => (failed ? reject(new Error('LOCK_FAILED')) : resolve());
          }),
      );
      h.deps.displayModes = async () => [
        { id: '1', width: 1920, height: 1080, current: true },
        { id: '2', width: 3840, height: 2160, current: false },
      ];
      h.deps.resolution = async (_display, _mode, beforeChange) => beforeChange();
      let finishRestore!: () => void;
      h.deps.restoreResolution = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishRestore = resolve;
          }),
      );
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'heartbeat', lease, lockOnExit: true });
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      await h.controller.request('phone', {
        op: 'resolution',
        lease,
        modeId: '2',
        temporary: true,
      });
      const settled = vi.fn();
      void h.controller.stop().catch(() => {});
      const quitting = h.controller.stopAndRestore().then(settled, settled);
      await vi.waitFor(() => expect(h.deps.lockScreen).toHaveBeenCalledOnce());
      expect(h.deps.restoreResolution).not.toHaveBeenCalled();
      finishLock();
      await vi.waitFor(() => expect(h.deps.restoreResolution).toHaveBeenCalledOnce());
      expect(h.controller.state).toBeNull();
      expect(settled).not.toHaveBeenCalled();
      finishRestore();
      await quitting;
      expect(settled).toHaveBeenCalledWith(
        failed ? expect.objectContaining({ message: 'LOCK_FAILED' }) : undefined,
      );
      expect(h.deps.restoreResolution).toHaveBeenCalledOnce();
    },
  );
  it.each([
    'temporary-missing',
    'temporary-failed',
    'system',
    'system-failed',
    'viewer',
    'restore-viewer',
    'system-restore-failed',
  ] as const)('does not lock during display cleanup: %s', async (operation) => {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {});
    h.deps.displayModes = async () => [{ id: '1', width: 1920, height: 1080, current: true }];
    h.deps.resolution = async (_display, _mode, beforeChange) => {
      beforeChange();
      if (operation !== 'system') throw new Error('MODE_FAILED');
    };
    const handle = {
      resize: vi.fn(async () => ({ id: '1', name: 'Main', width: 1280, height: 720 })),
      restore: vi.fn(async () => {
        throw new Error('MODE_FAILED');
      }),
      dispose: vi.fn(),
    };
    if (operation === 'viewer') handle.resize.mockRejectedValueOnce(new Error('MODE_FAILED'));
    h.deps.createViewerDisplay = vi.fn(async () => handle);
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'heartbeat', lease, lockOnExit: true });
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    if (operation === 'restore-viewer' || operation === 'system-restore-failed') {
      await h.controller.request('phone', {
        op: 'viewerDisplay',
        lease,
        width: 1280,
        height: 720,
        control: true,
      });
    }
    const changing = h.controller.request(
      'phone',
      operation === 'viewer'
        ? { op: 'viewerDisplay', lease, width: 1280, height: 720 }
        : operation === 'restore-viewer'
          ? { op: 'restoreViewerDisplay', lease }
          : {
              op: 'resolution',
              lease,
              modeId: operation === 'temporary-missing' ? '2' : '1',
              temporary: operation.startsWith('temporary'),
            },
    );
    if (operation === 'system') await changing;
    else
      await expect(changing).rejects.toThrow(
        operation === 'temporary-missing' ? 'DESKTOP_DISPLAY_MODE_MISSING' : 'MODE_FAILED',
      );
    await Promise.resolve();
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    expect(h.controller.state).toBeNull();
  });
  it('waits for an in-flight mode change before restoring after disconnect', async () => {
    const h = harness();
    let finish!: () => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const order: string[] = [];
    h.deps.displayModes = async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 3840, height: 2160, current: false },
    ];
    h.deps.resolution = async (_display, mode, beforeChange) => {
      beforeChange();
      if (mode === '2') {
        began();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      order.push(mode);
    };
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    const change = h.controller.request('phone', {
      op: 'resolution',
      lease,
      modeId: '2',
      temporary: true,
    });
    const rejected = expect(change).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    await started;
    await h.controller.request('phone', { op: 'stop', lease });
    await expect(h.start()).rejects.toThrow('DESKTOP_BUSY');
    expect(order).toEqual([]);
    finish();
    await rejected;
    await h.start();
    expect(order).toEqual(['2', '1']);
  });
  it('retains the original mode after a failed restore and retries before a new lease', async () => {
    const h = harness();
    h.deps.displayModes = async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 3840, height: 2160, current: false },
    ];
    let fail = true;
    h.deps.resolution = vi.fn(async (_display, mode, beforeChange) => {
      beforeChange();
      if (mode === '1' && fail) throw new Error('restore failed');
    });
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', { op: 'resolution', lease, modeId: '2', temporary: true });
    await h.controller.request('phone', { op: 'stop', lease });
    await expect(h.start()).rejects.toThrow('restore failed');
    fail = false;
    await h.start();
    expect(h.deps.resolution).toHaveBeenLastCalledWith(
      '1',
      '1',
      expect.any(Function),
      expect.objectContaining({ width: 1920, height: 1080 }),
    );
  });
  it.each(['stop', 'timeout', 'takeover', 'revoke'] as const)(
    'restores the first system mode after multiple changes on %s',
    async (ending) => {
      const h = harness();
      let modeId = '1';
      h.deps.displayModes = async () => [
        { id: '1', width: 1920, height: 1080, current: modeId === '1' },
        { id: '2', width: 3840, height: 2160, current: modeId === '2' },
        { id: '3', width: 1280, height: 720, current: modeId === '3' },
      ];
      h.deps.resolution = vi.fn(async (_display, mode, beforeChange) => {
        beforeChange();
        modeId = mode;
      });
      const { lease } = await h.start();
      for (const mode of ['2', '3']) {
        await h.controller.request('phone', { op: 'control', lease, enabled: true });
        const next = await h.controller.request('phone', {
          op: 'resolution',
          lease,
          modeId: mode,
          temporary: true,
        });
        expect(next).toMatchObject({ lease, controlling: false });
        expect(h.controller.hasLease(lease)).toBe(true);
        expect(modeId).toBe(mode);
      }
      if (ending === 'stop') await h.controller.request('phone', { op: 'stop', lease });
      else if (ending === 'timeout') {
        h.advance(60000);
        h.controller.tick();
      } else if (ending === 'revoke') {
        h.revoke();
        h.controller.tick();
      } else await h.controller.request('other', { op: 'start', displayId: '1', takeover: true });
      if (ending === 'revoke') await vi.waitFor(() => expect(modeId).toBe('1'));
      else if (ending !== 'takeover') await h.start();
      expect(modeId).toBe('1');
      expect(h.deps.resolution).toHaveBeenCalledTimes(3);
    },
  );
  it('keeps viewing and peer isolation after native input fails, and allows explicit control recovery', async () => {
    const h = harness(),
      lease = await h.start();
    await h.controller.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    h.controller.releaseControl();
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: false });
    expect(h.deps.stopInput).toHaveBeenCalledOnce();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    await expect(
      h.controller.request('phone', { op: 'heartbeat', lease: lease.lease }),
    ).resolves.toEqual({ controlling: false });
    await expect(
      h.controller.request('phone', { op: 'frame', lease: lease.lease }),
    ).resolves.toEqual({ jpeg: 'jpeg' });
    await expect(h.controller.request('other', { op: 'start', displayId: '1' })).rejects.toThrow(
      'DESKTOP_BUSY',
    );
    await expect(
      h.controller.request('phone', {
        op: 'input',
        lease: lease.lease,
        sequence: 1,
        events: [{ kind: 'move', x: 0.5, y: 0.5 }],
      }),
    ).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await expect(
      h.controller.request('phone', { op: 'control', lease: lease.lease, enabled: true }),
    ).resolves.toEqual({ controlling: true });
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
  });

  it('expires abandoned leases when the host status is polled', async () => {
    const h = harness();
    await h.start();
    h.advance(120_000);

    expect(h.controller.state).toBeNull();
    expect(h.deps.stopInput).toHaveBeenCalledOnce();
    expect(h.deps.stopVideo).toHaveBeenCalledOnce();
  });
  it('does not grant control after the native helper fails during startup', async () => {
    const h = harness(),
      lease = await h.start();
    let ready!: () => void;
    h.deps.startInput = () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      });
    const starting = h.controller.request('phone', {
      op: 'control',
      lease: lease.lease,
      enabled: true,
    });
    h.controller.releaseControl();
    ready();
    await expect(starting).rejects.toThrow();
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: false });
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
  });

  it.each([true, false])('uses the current privacy exit lock preference (%s)', async (enabled) => {
    const h = harness();
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.lockScreen = vi.fn(async (current) => {
      expect(current()).toBe(true);
    });
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', {
      op: 'privacyScreen',
      lease,
      enabled: true,
      lockOnExit: true,
    });
    await h.controller.request('phone', {
      op: 'privacyScreen',
      lease,
      enabled: true,
      lockOnExit: enabled,
    });
    await h.controller.stopPrivacyByUser();
    expect(h.deps.lockScreen).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(h.controller.state).toBeNull();
    await expect(h.controller.request('phone', { op: 'heartbeat', lease })).rejects.toThrow(
      'DESKTOP_STOPPED',
    );
  });
  it('ends privacy control even when locking fails', async () => {
    const h = harness();
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.lockScreen = vi.fn(async () => {
      throw new Error('LOCK_FAILED');
    });
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', {
      op: 'privacyScreen',
      lease,
      enabled: true,
      lockOnExit: true,
    });
    await expect(h.controller.stopPrivacyByUser()).rejects.toThrow('LOCK_FAILED');
    expect(h.controller.state).toBeNull();
  });
  it.each([
    ['local-privacy', 'covered', undefined, 1],
    ['local-privacy', 'unavailable', 'LOCK_FAILED', 1],
    ['shutdown', 'covered', undefined, 0],
  ] as const)(
    'holds a %s exit covered when locking fails (cover %s)',
    async (reason, cover, rejects, covers) => {
      const h = harness();
      h.deps.privacyScreen = vi.fn(async () => {});
      h.deps.stopPrivacyScreen = vi.fn();
      h.deps.lockScreen = vi.fn(async () => {
        throw new Error('LOCK_FAILED');
      });
      h.deps.coverLockFailure = vi.fn(async () => {
        expect(h.deps.stopPrivacyScreen).not.toHaveBeenCalled();
        if (cover === 'unavailable') throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      });
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      await h.controller.request('phone', {
        op: 'privacyScreen',
        lease,
        enabled: true,
        lockOnExit: true,
      });
      const ending = reason === 'local-privacy' ? h.controller.stopPrivacyByUser() : h.controller.stopAndRestore();
      if (rejects) await expect(ending).rejects.toThrow(rejects);
      else await ending.catch(() => {});
      expect(h.deps.coverLockFailure).toHaveBeenCalledTimes(covers);
      expect(h.controller.state).toBeNull();
    },
  );
  it.each([true, false])(
    'ends a failed session privacy screen like a lost connection (viewer protection %s)',
    async (lockOnExit) => {
      const h = harness();
      h.deps.privacyScreen = vi.fn(async () => {});
      h.deps.stopPrivacyScreen = vi.fn();
      h.deps.lockScreen = vi.fn(async () => {});
      h.deps.coverLockFailure = vi.fn(async () => {});
      h.deps.protectOnExit = vi.fn(async () => 'covered' as const);
      h.deps.exitCoverUp = () => true;
      h.deps.hostIdle = () => ({ awayAfterMs: 120_000, keepWhileWorking: false });
      const { lease } = (await h.controller.request('phone', {
        op: 'start', displayId: '1', lockOnExit,
      })) as RemoteDesktopLease;
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true, lockOnExit });
      await h.controller.privacyFailed();
      expect(h.controller.state).toBeNull();
      expect(h.deps.lockScreen).not.toHaveBeenCalled();
      expect(h.deps.coverLockFailure).not.toHaveBeenCalled();
      expect(h.deps.protectOnExit).toHaveBeenCalledTimes(lockOnExit ? 1 : 0);
      await h.controller.privacyFailed();
      expect(h.deps.protectOnExit).toHaveBeenCalledTimes(lockOnExit ? 1 : 0);
      await expect(
        h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
      ).resolves.toHaveProperty('lease');
    },
  );
  it('requires owner control and opt-in for synchronization and invalidates a delayed read on disable', async () => {
    const h = harness(),
      { lease } = await h.start();
    let finish!: (version: string) => void;
    h.deps.stopClipboardVersion = vi.fn();
    h.deps.clipboardVersion = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    await expect(
      h.controller.request('phone', { op: 'clipboardSync', lease, enabled: true }),
    ).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', { op: 'clipboardSync', lease, enabled: true });
    await expect(h.controller.request('other', { op: 'clipboardVersion', lease })).rejects.toThrow(
      'DESKTOP_LEASE_EXPIRED',
    );
    const read = h.controller.request('phone', { op: 'clipboardVersion', lease });
    await h.controller.request('phone', { op: 'clipboardSync', lease, enabled: false });
    expect(h.deps.stopClipboardVersion).toHaveBeenCalledOnce();
    finish('12');
    await expect(read).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    h.controller.stop();
    expect(h.deps.stopClipboardVersion).toHaveBeenCalledTimes(2);
  });
  it('restores privacy on lease expiry and invalidates an older enable after disable', async () => {
    const h = harness(),
      { lease } = await h.start();
    let finish!: () => void;
    let oldCurrent!: () => boolean;
    h.deps.stopPrivacyScreen = vi.fn();
    h.deps.privacyScreen = async (enabled, current) => {
      if (enabled) {
        oldCurrent = current;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
    };
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    const enable = h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
    await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: false });
    expect(oldCurrent()).toBe(false);
    finish();
    await expect(enable).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    h.advance(60000);
    h.controller.tick();
    expect(h.deps.stopPrivacyScreen).toHaveBeenCalled();
  });
  it('locks only on explicit owner exit and blocks takeover until lock completes', async () => {
    const h = harness(),
      first = await h.start();
    let finish!: () => void;
    h.deps.lockScreen = vi.fn(async (current) => {
      expect(current()).toBe(true);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await expect(
      h.controller.request('other', { op: 'stop', lease: first.lease, lockScreen: true }),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    const locking = h.controller.request('phone', {
      op: 'stop',
      lease: first.lease,
      lockScreen: true,
    });
    await expect(
      h.controller.request('other', { op: 'start', displayId: '1', takeover: true }),
    ).rejects.toThrow('DESKTOP_BUSY');
    finish();
    await expect(locking).resolves.toEqual({ ok: true });
    expect(h.deps.lockScreen).toHaveBeenCalledTimes(1);
    await expect(
      h.controller.request('phone', { op: 'stop', lease: first.lease, lockScreen: true }),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    const second = await h.start();
    await h.controller.request('phone', { op: 'stop', lease: second.lease });
    expect(h.deps.lockScreen).toHaveBeenCalledTimes(1);
  });
  it('invalidates delayed lock preparation after revocation and reports lock failure', async () => {
    const h = harness(),
      first = await h.start();
    let finish!: () => void;
    h.deps.lockScreen = async (current) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      expect(current()).toBe(false);
      throw new Error('DESKTOP_LOCK_FAILED');
    };
    const pending = h.controller.request('phone', {
      op: 'stop',
      lease: first.lease,
      lockScreen: true,
    });
    await Promise.resolve();
    h.revoke();
    finish();
    await expect(pending).rejects.toThrow('DESKTOP_LOCK_FAILED');
    expect(h.controller.state).toBeNull();
  });
  it('keeps plain protocol stop available for recovery without locking', async () => {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {});
    const { lease } = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      lockOnExit: true,
    })) as RemoteDesktopLease;
    await h.controller.request('phone', { op: 'stop', lease });
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    expect(h.controller.state).toBeNull();
  });
  it.each(['revoke', 'account'])(
    'cancels an in-flight lock on %s without cancelling for another peer',
    async (reason) => {
      const h = harness();
      let account = 'first';
      h.deps.authenticationSession = () => account;
      const first = await h.start();
      let signal!: AbortSignal;
      h.deps.lockScreen = async (_current, cancellation) => {
        signal = cancellation;
        await new Promise<void>((_resolve, reject) => {
          cancellation.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true,
          });
        });
      };
      const pending = h.controller.request('phone', {
        op: 'stop',
        lease: first.lease,
        lockScreen: true,
      });
      const rejected = expect(pending).rejects.toThrow('cancelled');
      await Promise.resolve();
      h.controller.stop('other');
      expect(signal.aborted).toBe(false);
      if (reason === 'revoke') {
        h.revoke();
        h.controller.tick();
      }
      if (reason === 'account') {
        account = 'second';
        h.controller.tick();
      }
      expect(signal.aborted).toBe(true);
      await rejected;
      expect(h.controller.state).toBeNull();
    },
  );
  it.each(['remote', 'disconnect', 'expiry', 'idle', 'local-privacy', 'shutdown', 'plain'])(
    'selects persistent privacy versus actual lock for %s',
    async (reason) => {
      const h = harness();
      h.deps.lockScreen = vi.fn(async () => {});
      h.deps.protectOnExit = vi.fn(async (current) => {
        expect(current()).toBe(true);
      });
      const { lease } = (await h.controller.request('phone', {
        op: 'start',
        displayId: '1',
        lockOnExit: true,
        ...(reason === 'idle' ? { idleTimeoutMinutes: 1 } : {}),
      })) as RemoteDesktopLease;
      if (reason === 'remote' || reason === 'plain')
        await h.controller.request('phone', { op: 'stop', lease, lockScreen: reason === 'remote' });
      if (reason === 'disconnect') h.controller.signalingLost('phone');
      if (reason === 'expiry' || reason === 'idle') {
        h.advance(reason === 'idle' ? 60_000 : 13_000);
        h.controller.tick();
      }
      if (reason === 'local-privacy') await h.controller.stopPrivacyByUser();
      if (reason === 'shutdown') await h.controller.stopAndRestore();
      await h.controller.stop('phone');
      const locks = reason === 'local-privacy' || reason === 'shutdown';
      expect(h.deps.lockScreen).toHaveBeenCalledTimes(locks ? 1 : 0);
      expect(h.deps.protectOnExit).toHaveBeenCalledTimes(!locks && reason !== 'plain' ? 1 : 0);
      expect(h.controller.state).toBeNull();
    },
  );
  it.each([
    ['expiry', 'lockScreen'],
    ['disconnect', 'lockScreen'],
    ['stop', 'lockScreen'],
    ['disconnect', 'protectOnExit'],
  ] as const)(
    'awaits %s / %s through network loss before removing session privacy masks',
    async (reason, protection) => {
      const h = harness();
      let finish!: () => void;
      let current!: () => boolean;
      let signal!: AbortSignal;
      h.deps.stopPrivacyScreen = vi.fn();
      h.deps[protection] = vi.fn((check, cancellation) => {
        current = check;
        signal = cancellation;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      });
      const { lease } = (await h.controller.request('phone', {
        op: 'start',
        displayId: '1',
        lockOnExit: true,
        control: true,
      })) as RemoteDesktopLease;
      h.controller.signalingLost('other');
      expect(h.controller.state).toEqual({ peer: 'phone', controlling: true });
      expect(h.deps[protection]).not.toHaveBeenCalled();
      if (reason === 'expiry') {
        h.advance(13000);
        h.controller.tick();
      }
      if (reason === 'disconnect') h.controller.signalingLost('phone');
      if (reason === 'stop') void h.controller.stop('phone');
      const stopped = h.controller.stop('phone');
      await Promise.resolve();
      expect(h.deps.stopInput).toHaveBeenCalled();
      expect(h.deps.stopPrivacyScreen).not.toHaveBeenCalled();
      h.advance(60000);
      h.controller.tick();
      h.controller.signalingLost('phone');
      expect(signal.aborted).toBe(false);
      expect(current()).toBe(true);
      expect(h.deps[protection]).toHaveBeenCalledOnce();
      expect(() =>
        h.controller.input(lease, 1, [{ kind: 'key', code: 'KeyA', down: true }]),
      ).toThrow('DESKTOP_VIEW_ONLY');
      await expect(
        h.controller.request('other', { op: 'start', displayId: '1', takeover: true }),
      ).rejects.toThrow('DESKTOP_BUSY');
      finish();
      await stopped;
      expect(h.controller.state).toBeNull();
      expect(h.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
    },
  );
  it.each([true, false])(
    'uses the latest heartbeat lock policy (%s), independent of privacy',
    async (enabled) => {
      const h = harness();
      h.deps.lockScreen = vi.fn(async () => {});
      h.deps.privacyScreen = vi.fn(async () => {});
      h.deps.hostIdle = () => ({ awayAfterMs: 120_000, keepWhileWorking: false });
      const { lease } = (await h.controller.request('phone', {
        op: 'start',
        displayId: '1',
        lockOnExit: !enabled,
        control: true,
      })) as RemoteDesktopLease;
      await h.controller.request('phone', { op: 'heartbeat', lease, lockOnExit: enabled });
      await h.controller.request('phone', {
        op: 'privacyScreen',
        lease,
        enabled: false,
        lockOnExit: !enabled,
      });
      await h.controller.stop('phone');
      expect(h.deps.lockScreen).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(h.controller.state).toBeNull();
    },
  );
  it.each(['peer-offline', 'signaling-lost', 'heartbeat-expired'] as const)(
    'respects the explicit exit policy on %s with host idle enabled',
    async (reason) => {
      for (const lockOnExit of [false, true, undefined]) {
        const h = harness();
        h.deps.lockScreen = vi.fn(async () => {});
        h.deps.protectOnExit = vi.fn(async () => {});
        h.deps.hostIdle = () => ({ awayAfterMs: 120_000, keepWhileWorking: false });
        await h.controller.request('phone', { op: 'start', displayId: '1', lockOnExit });
        h.controller.signalingLost('unrelated');
        expect(h.controller.state).not.toBeNull();
        if (reason === 'heartbeat-expired') {
          h.advance(12_000);
          h.controller.tick();
        } else h.controller.signalingLost(reason === 'peer-offline' ? 'phone' : undefined);
        await h.controller.stop();
        expect(h.deps.protectOnExit).toHaveBeenCalledTimes(lockOnExit === false ? 0 : 1);
        expect(h.deps.lockScreen).not.toHaveBeenCalled();
        expect(h.controller.state).toBeNull();
      }
    },
  );
  it.each(['resume', 'takeover'])('does not lock during an authorized %s handoff', async (kind) => {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {});
    await h.controller.request('phone', { op: 'start', displayId: '1', lockOnExit: true });
    await h.controller.request(kind === 'resume' ? 'phone' : 'other', {
      op: 'start',
      displayId: '1',
      [kind]: true,
      lockOnExit: true,
    });
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    await h.controller.stop();
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
  });
  it('releases a stalled fallback frame for another peer without stopping its lease', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(),
        first = await h.start();
      let finish!: (value: string) => void;
      h.deps.frame = () =>
        enumerateDesktopSources(
          () =>
            new Promise<string>((yes) => {
              finish = yes;
            }),
          5000,
        );
      const stalled = h.controller.request('phone', { op: 'frame', lease: first.lease });
      const rejection = expect(stalled).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
      const next = (await h.controller.request('other', {
        op: 'start',
        displayId: '1',
        takeover: true,
      })) as RemoteDesktopLease;
      await vi.advanceTimersByTimeAsync(5000);
      await rejection;
      const stops = vi.mocked(h.deps.stopVideo).mock.calls.length;
      h.advance(350);
      h.deps.frame = async () => 'new frame';
      await expect(
        h.controller.request('other', { op: 'frame', lease: next.lease }),
      ).resolves.toEqual({ jpeg: 'new frame' });
      finish('stale frame');
      await Promise.resolve();
      expect(h.controller.hasLease(next.lease)).toBe(true);
      expect(h.deps.stopVideo).toHaveBeenCalledTimes(stops);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps ICE and media retries inside their peer lease, including after takeover', async () => {
    const h = harness(),
      first = await h.start();
    let finish!: (value: RemoteDesktopIceReply) => void;
    h.deps.ice = vi.fn(
      () =>
        new Promise<RemoteDesktopIceReply>((resolve) => {
          finish = resolve;
        }),
    );
    const ice = { op: 'ice', lease: first.lease, attemptId: 'a', after: 0, candidates: [] };
    await expect(h.controller.request('other', ice)).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.deps.ice).not.toHaveBeenCalled();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    for (const attemptId of ['a', 'b'])
      await h.controller.request('phone', {
        op: 'offer',
        lease: first.lease,
        sdp: 'offer',
        attemptId,
      });
    expect(h.deps.stopInput).not.toHaveBeenCalled();
    expect(h.controller.hasLease(first.lease)).toBe(true);
    const pending = h.controller.request('phone', ice);
    const next = (await h.controller.request('other', {
      op: 'start',
      displayId: '1',
      takeover: true,
    })) as RemoteDesktopLease;
    const stopped = vi.mocked(h.deps.stopVideo).mock.calls.length;
    finish({ attemptId: 'a', next: 0, candidates: [], complete: false });
    await expect(pending).rejects.toThrow('DESKTOP_STOPPED');
    expect(h.controller.hasLease(next.lease)).toBe(true);
    expect(h.deps.stopVideo).toHaveBeenCalledTimes(stopped);
  });
  it.each(['success', 'failure'] as const)(
    'releases old geometry before the native write and preserves replacements on %s',
    async (outcome) => {
      const h = harness(),
        first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      let finish!: () => void;
      h.deps.resolution = async (_display, _mode, beforeChange) => {
        beforeChange();
        expect(h.controller.displayId).toBeNull();
        expect(h.controller.hasLease(first.lease)).toBe(false);
        if (h.controller.displayId === '1') h.controller.stop();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        if (outcome === 'failure') throw new Error('native failed');
      };
      const pending = h.controller.request('phone', {
        op: 'resolution',
        lease: first.lease,
        modeId: '1',
      });
      const next = (await h.controller.request('other', {
        op: 'start',
        displayId: '1',
      })) as RemoteDesktopLease;
      const stops = vi.mocked(h.deps.stopVideo).mock.calls.length;
      finish();
      if (outcome === 'success') await expect(pending).resolves.toEqual({ ok: true });
      else await expect(pending).rejects.toThrow('native failed');
      expect(h.controller.hasLease(next.lease)).toBe(true);
      expect(h.deps.stopVideo).toHaveBeenCalledTimes(stops);
    },
  );
  it.each(['release', 'takeover', 'revoke'] as const)(
    'invalidates pending resolution after %s without stopping replacement control',
    async (action) => {
      const h = harness();
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      let finish!: () => void;
      h.deps.resolution = vi.fn(async (_display, _mode, beforeChange) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        beforeChange();
      });
      const pending = h.controller.request('phone', { op: 'resolution', lease, modeId: '1' });
      let currentLease = lease;
      if (action === 'release') {
        await h.controller.request('phone', { op: 'control', lease, enabled: false });
        await h.controller.request('phone', { op: 'control', lease, enabled: true });
      } else if (action === 'takeover') {
        const next = (await h.controller.request('other', {
          op: 'start',
          displayId: '1',
          takeover: true,
        })) as RemoteDesktopLease;
        currentLease = next.lease;
        await h.controller.request('other', { op: 'control', lease: currentLease, enabled: true });
      } else {
        h.revoke();
      }
      finish();
      await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      if (action !== 'revoke') {
        expect(h.controller.hasLease(currentLease)).toBe(true);
        expect(h.controller.state?.controlling).toBe(true);
      }
    },
  );
  it('takes over only explicitly and prevents the evicted device from automatically returning', async () => {
    const h = harness();
    const first = await h.start();
    await expect(h.controller.request('other', { op: 'start', displayId: '1' })).rejects.toThrow(
      'DESKTOP_BUSY',
    );
    await expect(
      h.controller.request('other', { op: 'start', displayId: 'missing', takeover: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    expect(h.controller.hasLease(first.lease)).toBe(true);
    await expect(
      h.controller.request('other', { op: 'start', displayId: '1', takeover: true, resume: true }),
    ).rejects.toThrow('INVALID_REQUEST');
    const second = (await h.controller.request('other', {
      op: 'start',
      displayId: '1',
      takeover: true,
    })) as RemoteDesktopLease;
    expect(h.controller.hasLease(first.lease)).toBe(false);
    expect(h.controller.hasLease(second.lease)).toBe(true);
    await expect(h.controller.request('phone', { op: 'stop', lease: first.lease })).rejects.toThrow(
      'DESKTOP_STOPPED',
    );
    expect(h.controller.hasLease(second.lease)).toBe(true);
    h.controller.stop('other');
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');
  });
  it('recovers its own display with a fresh input sequence after a lost start reply', async () => {
    const h = harness();
    const first = await h.start();
    await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
    h.controller.input(first.lease, 100, [{ kind: 'release' }]);
    for (const request of [{ displayId: '1' }, { displayId: 'other', resume: true }])
      await expect(h.controller.request('phone', { op: 'start', ...request })).rejects.toThrow(
        'DESKTOP_BUSY',
      );
    await expect(
      h.controller.request('other', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_BUSY');
    const next = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      resume: true,
    })) as RemoteDesktopLease;
    expect(next.lease).not.toBe(first.lease);
    expect(h.controller.hasLease(first.lease)).toBe(false);
    expect(h.deps.stopInput).toHaveBeenCalledTimes(1);
    expect(h.deps.stopVideo).toHaveBeenCalledTimes(1);
    await expect(h.controller.request('phone', { op: 'stop', lease: first.lease })).rejects.toThrow(
      'DESKTOP_LEASE_EXPIRED',
    );
    await h.controller.request('phone', { op: 'control', lease: next.lease, enabled: true });
    h.controller.input(next.lease, 0, [{ kind: 'release' }]);
    expect(h.deps.input).toHaveBeenCalledTimes(2);
    expect(h.controller.hasLease(next.lease)).toBe(true);
  });
  it.each(['cancel', 'revoke', 'host-stop', 'reject'] as const)(
    'does not revive a pending same-peer resume after %s',
    async (event) => {
      const h = harness();
      const first = await h.start();
      let resolve!: (value: Awaited<ReturnType<DesktopControllerDeps['capabilities']>>) => void;
      let reject!: (reason: Error) => void;
      const caps = await h.deps.capabilities();
      h.deps.capabilities = () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        });
      const pending = h.controller
        .request('phone', { op: 'start', displayId: '1', resume: true })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(resolve).toBeTypeOf('function');
      await expect(
        h.controller.request('other', { op: 'start', displayId: '1', takeover: true }),
      ).rejects.toThrow('DESKTOP_BUSY');
      if (event === 'cancel') h.controller.stop('phone');
      if (event === 'revoke') h.revoke();
      if (event === 'host-stop') h.controller.stopByUser();
      if (event === 'reject') reject(new Error('capture unavailable'));
      else resolve(caps);
      expect(await pending).toBeInstanceOf(Error);
      expect(h.controller.hasLease(first.lease)).toBe(event === 'reject');
      if (event === 'reject') expect(h.deps.stopVideo).not.toHaveBeenCalled();
    },
  );
  it('rejects a late frame from the resumed lease and keeps capturing for its replacement', async () => {
    const h = harness();
    const first = await h.start();
    let finish!: (jpeg: string) => void;
    h.deps.frame = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const frame = h.controller.request('phone', { op: 'frame', lease: first.lease });
    const next = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      resume: true,
    })) as RemoteDesktopLease;
    finish('old frame');
    await expect(frame).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    h.advance(350);
    h.deps.frame = vi.fn(async () => 'new frame');
    await expect(
      h.controller.request('phone', { op: 'frame', lease: next.lease }),
    ).resolves.toEqual({ jpeg: 'new frame' });
    expect(h.controller.hasLease(next.lease)).toBe(true);
    expect(h.deps.stopVideo).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    'bounds relay frames with cursor overlay=%s without stopping the lease',
    async (overlay) => {
      const h = harness();
      const { lease } = await h.start();
      const cursor = null;
      for (const bytes of [180_000, 180_001, 180_000]) {
        const jpeg = Buffer.alloc(bytes).toString('base64');
        h.deps.frame = vi.fn(async () => (overlay ? { jpeg, cursor } : jpeg));
        const result = await h.controller.request('phone', {
          op: 'frame',
          lease,
          cursorOverlay: overlay,
        });
        expect(result).toEqual(
          bytes > 180_000 ? { jpeg: null } : overlay ? { jpeg, cursor } : { jpeg },
        );
        h.advance(350);
      }
      expect(h.controller.hasLease(lease)).toBe(true);
      expect(h.deps.stopVideo).not.toHaveBeenCalled();
      expect(h.deps.stopInput).not.toHaveBeenCalled();
    },
  );
  it('keeps the same lease and video negotiation through an empty fallback frame', async () => {
    const h = harness();
    h.deps.frame = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('jpeg');
    const { lease } = await h.start();
    await expect(h.controller.request('phone', { op: 'frame', lease })).resolves.toEqual({
      jpeg: null,
    });
    h.advance(350);
    await expect(h.controller.request('phone', { op: 'frame', lease })).resolves.toEqual({
      jpeg: 'jpeg',
    });
    expect(h.controller.hasLease(lease)).toBe(true);
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
  });
  it('remembers a stop after the peer went offline and isolates each peer recovery decision', async () => {
    const h = harness();
    const first = await h.start();
    h.controller.stop('phone');
    h.controller.stopByUser();
    const other = (await h.controller.request('other', {
      op: 'start',
      displayId: '1',
    })) as RemoteDesktopLease;
    h.controller.stopByUser();
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('STOPPED');
    await expect(
      h.controller.request('other', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('STOPPED');
    const explicit = await h.start();
    expect(explicit.lease).not.toBe(first.lease);
    h.controller.stop('phone');
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).resolves.toHaveProperty('lease');
  });
  it('distinguishes explicit host disconnect from an expired connection for recovery', async () => {
    const h = harness();
    const { lease } = await h.start();
    h.controller.stopByUser();
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('STOPPED');
    await expect(h.controller.request('phone', { op: 'heartbeat', lease })).rejects.toThrow(
      'DESKTOP_STOPPED',
    );
    expect(() => h.controller.input(lease, 1, [{ kind: 'release' }])).toThrow('DESKTOP_STOPPED');
    await expect(h.controller.request('other', { op: 'heartbeat', lease })).rejects.toThrow(
      'EXPIRED',
    );
    const next = (await h.controller.request('other', {
      op: 'start',
      displayId: '1',
    })) as RemoteDesktopLease;
    await expect(h.controller.request('phone', { op: 'stop', lease })).rejects.toThrow('STOPPED');
    await expect(
      h.controller.request('other', { op: 'heartbeat', lease: next.lease }),
    ).resolves.toEqual({ controlling: false });
    h.controller.stop();
    await expect(
      h.controller.request('other', { op: 'heartbeat', lease: next.lease }),
    ).rejects.toThrow('EXPIRED');
  });
  it('keeps the host disconnect reason when an input grant completes late', async () => {
    const h = harness();
    const { lease } = await h.start();
    let finish!: () => void;
    h.deps.startInput = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    const control = h.controller.request('phone', { op: 'control', lease, enabled: true });
    h.controller.stopByUser();
    finish();
    await expect(control).rejects.toThrow('STOPPED');
    expect(h.controller.state).toBeNull();
  });
  it('requires local opt-in for the dedicated guide and never starts a lease while guiding', async () => {
    const h = harness();
    h.deps.permissions = vi.fn(async () => ({
      screenRecording: 'missing' as const,
      accessibility: 'granted' as const,
    }));
    await h.controller.request('phone', { op: 'permissions', action: 'guide' });
    expect(h.deps.permissions).toHaveBeenCalledExactlyOnceWith('guide');
    expect(h.controller.state).toBeNull();
    h.revoke();
    await expect(
      h.controller.request('phone', { op: 'permissions', action: 'guide' }),
    ).rejects.toThrow('DISABLED');
    expect(h.deps.permissions).toHaveBeenCalledTimes(1);
  });
  it('requires screen permission to view, while missing accessibility still allows view-only', async () => {
    const h = harness();
    const caps = await h.deps.capabilities();
    h.deps.capabilities = async () => ({
      ...caps,
      permissions: { screenRecording: 'missing', accessibility: 'granted' },
    });
    await expect(h.start()).rejects.toThrow('SCREEN_PERMISSION');
    expect(h.controller.state).toBeNull();
    h.deps.capabilities = async () => ({
      ...caps,
      permissions: { screenRecording: 'granted', accessibility: 'missing' },
    });
    expect((await h.start()).controlling).toBe(false);
  });
  it('starts view-only and binds every action to the actual peer and lease', async () => {
    const h = harness();
    const { lease } = await h.start();
    expect(h.controller.state?.controlling).toBe(false);
    await expect(
      h.controller.request('other', { op: 'control', lease, enabled: true }),
    ).rejects.toThrow('EXPIRED');
    await expect(
      h.controller.request('phone', {
        op: 'input',
        lease,
        sequence: 1,
        events: [{ kind: 'release' }],
      }),
    ).rejects.toThrow('VIEW_ONLY');
    expect(h.deps.input).not.toHaveBeenCalled();
  });
  it('expires a lost phone and releases input/video; a different peer cannot stop it', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    h.controller.stop('other');
    expect(h.controller.state).not.toBeNull();
    h.advance(12001);
    h.controller.tick();
    expect(h.controller.state).toBeNull();
    expect(h.deps.stopInput).toHaveBeenCalled();
    expect(h.deps.stopVideo).toHaveBeenCalled();
  });
  it('never replays input and rechecks revoked authorization on the RTC path', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    h.controller.input(lease, 2, [{ kind: 'key', code: 'KeyA', down: true }]);
    h.controller.input(lease, 2, [{ kind: 'key', code: 'KeyA', down: true }]);
    expect(h.deps.input).toHaveBeenCalledTimes(1);
    h.revoke();
    expect(() => h.controller.input(lease, 3, [{ kind: 'release' }])).toThrow('EXPIRED');
    expect(h.deps.input).toHaveBeenCalledTimes(1);
  });
  it('discards capture completed after local stop and bounds concurrent frame capture', async () => {
    const h = harness();
    const { lease } = await h.start();
    let finish!: (value: string) => void;
    h.deps.frame = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const first = h.controller.request('phone', { op: 'frame', lease });
    expect(await h.controller.request('phone', { op: 'frame', lease })).toEqual({ jpeg: null });
    h.controller.stop();
    finish('private-screen');
    await expect(first).rejects.toThrow('EXPIRED');
  });
  it('cannot resurrect control when the native helper becomes ready after stop', async () => {
    const h = harness();
    const { lease } = await h.start();
    let finish!: () => void;
    h.deps.startInput = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const start = h.controller.request('phone', { op: 'control', lease, enabled: true });
    const waiting = h.controller.request('phone', { op: 'control', lease, enabled: true });
    await Promise.resolve();
    h.controller.stop();
    finish();
    await expect(start).rejects.toThrow('EXPIRED');
    await expect(waiting).rejects.toThrow('EXPIRED');
    expect(h.controller.state).toBeNull();
  });
  it('arbitrates pending starts instead of allocating two leases', async () => {
    const h = harness();
    const first = h.start();
    await expect(h.start()).rejects.toThrow('BUSY');
    await first;
  });
  it('cancels a pending start when that peer disconnects', async () => {
    const h = harness();
    const first = h.start();
    h.controller.stop('phone');
    await expect(first).rejects.toThrow('DISABLED');
    expect(h.controller.state).toBeNull();
  });
  it('cancels a disconnected takeover candidate without affecting the current owner', async () => {
    const h = harness();
    const first = await h.start();
    await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
    let finishCopy!: (value: string) => void;
    let currentCopy!: () => boolean;
    h.deps.clipboard = (_action, _text, isCurrent) => {
      currentCopy = isCurrent;
      return new Promise<string>((resolve) => {
        finishCopy = resolve;
      });
    };
    const copy = h.controller.request('phone', {
      op: 'clipboard',
      lease: first.lease,
      action: 'copy',
    });
    const caps = await h.deps.capabilities();
    let finishStart!: (value: typeof caps) => void;
    h.deps.capabilities = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<typeof caps>((resolve) => {
            finishStart = resolve;
          }),
      )
      .mockResolvedValue(caps);
    const next = h.controller.request('other', { op: 'start', displayId: '1', takeover: true });
    const changes = vi.mocked(h.deps.changed).mock.calls.length;
    h.controller.stop('other');
    h.controller.stop('other');
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: true });
    expect(h.controller.hasLease(first.lease)).toBe(true);
    expect(h.deps.stopInput).not.toHaveBeenCalled();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    expect(h.deps.changed).toHaveBeenCalledTimes(changes);
    expect(currentCopy()).toBe(true);
    h.controller.input(first.lease, 1, [{ kind: 'release' }]);
    expect(h.deps.input).toHaveBeenCalledTimes(1);
    finishCopy('selected');
    await expect(copy).resolves.toEqual({ text: 'selected' });
    finishStart(caps);
    await expect(next).rejects.toThrow('DESKTOP_DISABLED');
    expect(h.controller.hasLease(first.lease)).toBe(true);
    await expect(
      h.controller.request('other', { op: 'start', displayId: '1', takeover: true }),
    ).resolves.toHaveProperty('lease');
  });
  it.each([false, true])(
    'isolates unrelated peer stop while retaining global cancellation (global=%s)',
    async (global) => {
      const h = harness();
      const pending = h.start();
      if (global) h.controller.stop();
      else h.controller.stop('unrelated');
      if (global) {
        await expect(pending).rejects.toThrow('DESKTOP_DISABLED');
        expect(h.controller.state).toBeNull();
      } else {
        await expect(pending).resolves.toHaveProperty('lease');
        expect(h.deps.stopVideo).not.toHaveBeenCalled();
      }
    },
  );
  it('releases control after an input failure without ending the lease or its media', async () => {
    const h = harness();
    const lease = await h.start();
    await h.controller.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    h.controller.input(lease.lease, 1, [{ kind: 'release' }]);
    expect(h.deps.input).toHaveBeenCalledTimes(1);
    h.controller.releaseControl();
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: false });
    expect(h.controller.hasLease(lease.lease)).toBe(true);
    expect(h.deps.stopInput).toHaveBeenCalledTimes(1);
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    expect(h.deps.changed).toHaveBeenCalled();
    await expect(
      h.controller.request('phone', { op: 'heartbeat', lease: lease.lease }),
    ).resolves.toEqual({ controlling: false });
    await expect(
      h.controller.request('phone', {
        op: 'input',
        lease: lease.lease,
        sequence: 2,
        events: [{ kind: 'release' }],
      }),
    ).rejects.toThrow('VIEW_ONLY');
    expect(h.deps.input).toHaveBeenCalledTimes(1);
    await expect(
      h.controller.request('phone', { op: 'frame', lease: lease.lease }),
    ).resolves.toEqual({ jpeg: 'jpeg' });
  });
  it('lets the same viewer take control again after a release without touching the media', async () => {
    const h = harness();
    const lease = await h.start();
    await h.controller.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    h.controller.releaseControl();
    await h.controller.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: true });
    expect(h.deps.startInput).toHaveBeenCalledTimes(2);
    await expect(h.controller.request('other', { op: 'start', displayId: '1' })).rejects.toThrow(
      'BUSY',
    );
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    expect(h.deps.stopInput).toHaveBeenCalledTimes(1);
  });
  it('ignores a release when no viewer controls anything', async () => {
    const h = harness();
    const lease = await h.start();
    h.controller.releaseControl();
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: false });
    expect(h.deps.stopInput).not.toHaveBeenCalled();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    expect(h.controller.hasLease(lease.lease)).toBe(true);
  });
  it.each([false, true])(
    'repairs native input once, renewed only by fresh input (%s)',
    async (freshInput) => {
      const h = harness();
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      h.controller.input(lease, 1, [{ kind: 'key', code: 'KeyA', down: true }]);
      await h.controller.releaseControl(true);
      expect(h.controller.state).toEqual({ peer: 'phone', controlling: true });
      expect(h.deps.startInput).toHaveBeenCalledTimes(2);
      expect(h.deps.input).toHaveBeenCalledTimes(1);
      expect(h.deps.stopVideo).not.toHaveBeenCalled();
      if (freshInput) h.controller.input(lease, 2, [{ kind: 'release' }]);
      await h.controller.releaseControl(true);
      expect(h.controller.state?.controlling).toBe(freshInput);
      expect(h.deps.startInput).toHaveBeenCalledTimes(freshInput ? 3 : 2);
    },
  );
  it('does not restart recursively when native recovery fails during startup', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    vi.mocked(h.deps.startInput).mockImplementationOnce(async () => {
      await h.controller.releaseControl(true);
      throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    });
    await h.controller.releaseControl(true);
    expect(h.controller.state?.controlling).toBe(false);
    expect(h.deps.startInput).toHaveBeenCalledTimes(2);
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
  });
  it.each(['presentation', 'stop', 'takeover', 'revoked', 'control'])(
    'does not restore failed input after a newer %s decision',
    async (ending) => {
      const h = harness();
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      const recovery = h.controller.releaseControl(true);
      if (ending === 'stop') h.controller.stopByUser();
      else if (ending === 'revoked') h.revoke();
      else if (ending === 'takeover')
        await h.controller.request('other', { op: 'start', displayId: '1', takeover: true });
      else
        await h.controller.request('phone', {
          op: ending,
          lease,
          enabled: ending === 'presentation',
        });
      await recovery;
      expect(h.deps.startInput).toHaveBeenCalledTimes(1);
      expect(h.controller.state?.controlling ?? false).toBe(false);
    },
  );
  it.each([false, true])(
    'preserves safety settings during input repair, clearing only on failure (%s)',
    async (failed) => {
      const h = harness();
      h.deps.privacyScreen = vi.fn(async () => {});
      h.deps.stopPrivacyScreen = vi.fn();
      h.deps.hostMute = vi.fn(async () => {});
      h.deps.stopHostMute = vi.fn(async () => {});
      h.deps.clipboardVersion = vi.fn(async () => '1');
      h.deps.stopClipboardVersion = vi.fn();
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
      await h.controller.request('phone', { op: 'hostMute', lease, enabled: true });
      await h.controller.request('phone', { op: 'clipboardSync', lease, enabled: true });
      if (failed)
        vi.mocked(h.deps.startInput).mockRejectedValueOnce(new Error('DESKTOP_INPUT_UNAVAILABLE'));
      await h.controller.releaseControl(true);
      expect(h.deps.stopPrivacyScreen).toHaveBeenCalledTimes(failed ? 1 : 0);
      expect(h.deps.stopHostMute).toHaveBeenCalledTimes(failed ? 1 : 0);
      expect(h.deps.stopClipboardVersion).toHaveBeenCalledTimes(failed ? 1 : 0);
      expect(h.controller.state?.controlling).toBe(!failed);
    },
  );
});
it.each(['control', 'failure', 'stop'] as const)(
  'releases input before failing safety restoration on %s, without stopping replacement input',
  async (kind) => {
    const h = harness(),
      { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    let rejectRestore!: (error: Error) => void;
    h.deps.stopHostMute = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectRestore = reject;
        }),
    );
    h.deps.stopPrivacyScreen = vi.fn();
    let result: Promise<unknown> | undefined;
    if (kind === 'failure') h.controller.releaseControl();
    else if (kind === 'stop') h.controller.stop();
    else result = h.controller.request('phone', { op: kind, lease, enabled: false });
    expect(h.deps.stopInput).toHaveBeenCalledOnce();
    expect(h.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
    expect(h.controller.state?.controlling ?? false).toBe(false);
    if (kind === 'stop') {
      const nextStart = h.start();
      await Promise.resolve();
      await Promise.resolve();
      expect(h.controller.state).toBeNull();
      rejectRestore(new Error('restore failed'));
      const next = await nextStart;
      await h.controller.request('phone', { op: 'control', lease: next.lease, enabled: true });
      expect(h.deps.stopInput).toHaveBeenCalledOnce();
      expect(h.controller.state?.controlling).toBe(true);
      return;
    }
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    const rejection = result ? expect(result).rejects.toThrow('restore failed') : Promise.resolve();
    rejectRestore(new Error('restore failed'));
    await rejection;
    await Promise.resolve();
    expect(h.deps.stopInput).toHaveBeenCalledOnce();
    expect(h.controller.state?.controlling).toBe(true);
  },
);
it.each(['control', 'failure'] as const)(
  'revokes safety effects on %s control loss',
  async (kind) => {
    const h = harness(),
      { lease } = await h.start();
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = vi.fn();
    h.deps.stopHostMute = vi.fn();
    for (const op of ['privacyScreen', 'hostMute'] as const)
      await expect(h.controller.request('phone', { op, lease, enabled: true })).rejects.toThrow(
        'DESKTOP_VIEW_ONLY',
      );
    expect(h.deps.privacyScreen).not.toHaveBeenCalled();
    expect(h.deps.hostMute).not.toHaveBeenCalled();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
    await h.controller.request('phone', { op: 'hostMute', lease, enabled: true });
    if (kind === 'failure') h.controller.releaseControl();
    else await h.controller.request('phone', { op: kind, lease, enabled: false });
    expect(h.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
    expect(h.deps.stopHostMute).toHaveBeenCalledOnce();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
  },
);
it('retires the lease after a reported mute failure without a duplicate safety warning', async () => {
  const { WindowsMuteError } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  const h = harness();
  const { lease } = await h.start();
  await h.controller.request('phone', { op: 'control', lease, enabled: true });
  h.deps.stopHostMute = vi.fn(async () => { throw new WindowsMuteError(); });
  diagnosticWarn.mockClear();
  await expect(h.controller.request('phone', { op: 'control', lease, enabled: false }))
    .rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  await expect(h.controller.request('phone', { op: 'hostMute', lease, enabled: true }))
    .rejects.toThrow('DESKTOP_VIEW_ONLY');
  await h.controller.request('phone', { op: 'stop', lease });
  expect(h.deps.stopVideo).toHaveBeenCalled();
  expect(diagnosticWarn).not.toHaveBeenCalled();
});

it('keeps privacy and host mute through phone picture-in-picture, stopping only clipboard sync', async () => {
  const h = harness(),
    { lease } = await h.start();
  let privacyCurrent!: () => boolean;
  h.deps.privacyScreen = vi.fn(async (_enabled, current) => {
    privacyCurrent = current;
  });
  h.deps.hostMute = vi.fn(async () => {});
  h.deps.stopPrivacyScreen = vi.fn();
  h.deps.stopHostMute = vi.fn(async () => {});
  h.deps.clipboardVersion = vi.fn(async () => '1');
  h.deps.stopClipboardVersion = vi.fn();
  await h.controller.request('phone', { op: 'control', lease, enabled: true });
  await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
  await h.controller.request('phone', { op: 'hostMute', lease, enabled: true });
  await h.controller.request('phone', { op: 'clipboardSync', lease, enabled: true });
  await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
  expect(h.controller.state?.controlling).toBe(false);
  expect(h.controller.viewOnlyBackground).toBe(true);
  expect(privacyCurrent()).toBe(true);
  expect(h.deps.stopPrivacyScreen).not.toHaveBeenCalled();
  expect(h.deps.stopHostMute).not.toHaveBeenCalled();
  expect(h.deps.stopClipboardVersion).toHaveBeenCalledOnce();
  await expect(h.controller.request('phone', { op: 'clipboardVersion', lease })).rejects.toThrow(
    'DESKTOP_CLIPBOARD_UNAVAILABLE',
  );
  await h.controller.request('phone', { op: 'presentation', lease, enabled: false });
  await h.controller.request('phone', { op: 'control', lease, enabled: true });
  await expect(
    h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true }),
  ).resolves.toEqual({ enabled: true });
  expect(h.deps.privacyScreen).toHaveBeenCalledOnce();
  await h.controller.request('phone', { op: 'stop', lease });
  expect(h.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
  expect(privacyCurrent()).toBe(false);
});
it('clears masks kept for picture-in-picture when control cannot be reacquired', async () => {
  const h = harness(),
    { lease } = await h.start();
  h.deps.privacyScreen = vi.fn(async () => {});
  h.deps.hostMute = vi.fn(async () => {});
  h.deps.stopPrivacyScreen = vi.fn();
  h.deps.stopHostMute = vi.fn(async () => {});
  await h.controller.request('phone', { op: 'control', lease, enabled: true });
  await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
  await h.controller.request('phone', { op: 'hostMute', lease, enabled: true });
  await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
  vi.mocked(h.deps.startInput).mockRejectedValueOnce(new Error('DESKTOP_INPUT_UNAVAILABLE'));
  await expect(
    h.controller.request('phone', { op: 'presentation', lease, enabled: false }),
  ).resolves.toEqual({ controlling: false });
  await expect(
    h.controller.request('phone', { op: 'control', lease, enabled: true }),
  ).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
  expect(h.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
  expect(h.deps.stopHostMute).toHaveBeenCalledOnce();
});
it('checks cached manual privacy before acknowledging it and rejects a late reply after disable', async () => {
  const { controller, deps, start } = harness();
  const { lease } = await start();
  await controller.request('phone', { op: 'control', lease, enabled: true });
  deps.privacyScreen = vi.fn(async () => {});
  const enable = () => controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
  const check = vi.fn(async () => {});
  deps.recheckPrivacyScreen = check;
  await enable();
  expect(check).not.toHaveBeenCalled();
  await expect(enable()).resolves.toEqual({ enabled: true });
  expect(deps.privacyScreen).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledOnce();
  check.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await expect(enable()).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  let finish!: () => void;
  check.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const pending = enable();
  await controller.request('phone', { op: 'privacyScreen', lease, enabled: false });
  finish();
  await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(deps.privacyScreen).toHaveBeenCalledTimes(2);
});

it('joins duplicate privacy initialization and invalidates it on control loss', async () => {
  const h = harness(),
    { lease } = await h.start();
  await h.controller.request('phone', { op: 'control', lease, enabled: true });
  let ready!: () => void;
  h.deps.privacyScreen = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
  );
  const first = h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
  const second = h.controller.request('phone', {
    op: 'privacyScreen',
    lease,
    enabled: true,
    lockOnExit: true,
  });
  let settled = false;
  void second.then(
    () => {
      settled = true;
    },
    () => {},
  );
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(h.deps.privacyScreen).toHaveBeenCalledOnce();
  h.controller.releaseControl();
  const errors = Promise.all([
    expect(first).rejects.toThrow('DESKTOP_LEASE_EXPIRED'),
    expect(second).rejects.toThrow('DESKTOP_LEASE_EXPIRED'),
  ]);
  ready();
  await errors;
});

describe('live display switch', () => {
  function modes(h: ReturnType<typeof harness>) {
    h.deps.displayModes = vi.fn(async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 3840, height: 2160, current: false },
    ]);
    h.deps.resolution = vi.fn(async () => {});
  }
  it.each([
    ['kept', true, true, true],
    ['not requested', false, true, true],
    ['capture cannot pause', true, false, true],
    ['capture gone after the change', true, true, false],
  ] as const)(
    'holds video across a temporary resolution only when %s allows it',
    async (_name, keepVideo, canPause, canResume) => {
      const h = harness();
      modes(h);
      h.deps.pauseVideo = vi.fn(() => canPause);
      h.deps.resumeVideo = vi.fn(async () => canResume);
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      vi.mocked(h.deps.stopVideo).mockClear();
      const result = (await h.controller.request('phone', {
        op: 'resolution',
        lease,
        modeId: '2',
        temporary: true,
        ...(keepVideo ? { keepVideo: true } : {}),
      })) as RemoteDesktopLease;
      const kept = keepVideo && canPause && canResume;
      expect(result).toMatchObject({ lease, controlling: false });
      expect(result.display).toMatchObject({ id: '1', width: 3840, height: 2160 });
      expect(result.videoKept).toBe(kept ? true : undefined);
      expect(h.deps.stopVideo).toHaveBeenCalledTimes(kept ? 0 : 1);
      if (keepVideo && canPause) expect(h.deps.resumeVideo).toHaveBeenCalledWith(result.display);
      else expect(h.deps.resumeVideo).not.toHaveBeenCalled();
      expect(h.controller.state).not.toBeNull();
    },
  );
  it('ends the session as before when a kept display change fails', async () => {
    const h = harness();
    modes(h);
    h.deps.resolution = vi.fn(async () => {
      throw new Error('DESKTOP_DISPLAY_MODE_FAILED');
    });
    h.deps.pauseVideo = vi.fn(() => true);
    h.deps.resumeVideo = vi.fn(async () => true);
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await expect(
      h.controller.request('phone', {
        op: 'resolution',
        lease,
        modeId: '2',
        temporary: true,
        keepVideo: true,
      }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODE_FAILED');
    expect(h.deps.resumeVideo).not.toHaveBeenCalled();
    expect(h.deps.stopVideo).toHaveBeenCalled();
    expect(h.controller.state).toBeNull();
  });
});
it('forwards viewerHidden for the bound lease without needing control', async () => {
  const h = harness(),
    { lease } = await h.start();
  await expect(
    h.controller.request('phone', { op: 'viewerHidden', lease, hidden: true }),
  ).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  h.deps.viewerHidden = vi.fn(async () => {});
  await expect(
    h.controller.request('phone', { op: 'viewerHidden', lease, hidden: true }),
  ).resolves.toEqual({ hidden: true });
  await h.controller.request('phone', { op: 'viewerHidden', lease, hidden: false });
  expect(h.deps.viewerHidden).toHaveBeenNthCalledWith(1, lease, true);
  expect(h.deps.viewerHidden).toHaveBeenNthCalledWith(2, lease, false);
  await expect(
    h.controller.request('phone', { op: 'viewerHidden', lease: 'stale', hidden: true }),
  ).rejects.toThrow();
  expect(h.deps.viewerHidden).toHaveBeenCalledTimes(2);
  expect(h.controller.state?.controlling).toBe(false);
  h.deps.viewerHidden = vi.fn(async () => {
    throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  });
  await expect(
    h.controller.request('phone', { op: 'viewerHidden', lease, hidden: false }),
  ).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
});
it('reports each background viewing change once, ending it when control returns', async () => {
  const h = harness(),
    { lease } = await h.start();
  h.deps.videoBackground = vi.fn();
  expect(h.controller.isBackgroundViewing(lease)).toBe(false);
  await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
  await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
  expect(h.controller.isBackgroundViewing(lease)).toBe(true);
  expect(h.controller.isBackgroundViewing('stale')).toBe(false);
  await h.controller.request('phone', { op: 'control', lease, enabled: true });
  expect(h.controller.isBackgroundViewing(lease)).toBe(false);
  await h.controller.request('phone', { op: 'presentation', lease, enabled: true });
  await h.controller.request('phone', { op: 'presentation', lease, enabled: false });
  expect(vi.mocked(h.deps.videoBackground).mock.calls).toEqual([
    [lease, true],
    [lease, false],
    [lease, true],
    [lease, false],
  ]);
});
it('waits for an in-flight control start instead of refusing the next request as busy', async () => {
  const h = harness(),
    { lease } = await h.start();
  let started!: () => void;
  h.deps.startInput = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        started = resolve;
      }),
  );
  h.deps.videoBackground = vi.fn();
  const starting = h.controller.request('phone', { op: 'control', lease, enabled: true });
  await Promise.resolve();
  const waiting = h.controller.request('phone', { op: 'control', lease, enabled: true });
  let settled = false;
  void waiting.then(
    () => (settled = true),
    () => (settled = true),
  );
  await Promise.resolve();
  expect(settled).toBe(false);
  started();
  const [, reply] = await Promise.all([starting, waiting]);
  expect((reply as { controlling: boolean }).controlling).toBe(true);
  expect(vi.mocked(h.deps.startInput).mock.calls.length).toBe(1);
});
it('does not mistake a sibling retry for revocation after a failed start', async () => {
  const h = harness(),
    { lease } = await h.start();
  let fail!: (error: Error) => void;
  let finish!: () => void;
  h.deps.startInput = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
  const first = h.controller.request('phone', { op: 'control', lease, enabled: true });
  const firstFailure = expect(first).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
  const second = h.controller.request('phone', { op: 'control', lease, enabled: true });
  const third = h.controller.request('phone', { op: 'control', lease, enabled: true });
  fail(new Error('DESKTOP_INPUT_UNAVAILABLE'));
  await firstFailure;
  await Promise.resolve();
  finish();
  await expect(Promise.all([second, third])).resolves.toEqual([
    expect.objectContaining({ controlling: true }),
    expect.objectContaining({ controlling: true }),
  ]);
  expect(h.deps.startInput).toHaveBeenCalledTimes(2);
});
it('refuses a control start that waited through a revoke instead of switching control back on', async () => {
  const h = harness(),
    { lease } = await h.start();
  let started!: () => void;
  h.deps.startInput = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        started = resolve;
      }),
  );
  h.deps.videoBackground = vi.fn();
  const starting = h.controller.request('phone', { op: 'control', lease, enabled: true });
  await Promise.resolve();
  const waiting = h.controller.request('phone', { op: 'control', lease, enabled: true });
  await h.controller.request('phone', { op: 'control', lease, enabled: false });
  const failing = Promise.all([
    expect(starting).rejects.toThrow('DESKTOP_LEASE_EXPIRED'),
    expect(waiting).rejects.toThrow('DESKTOP_LEASE_EXPIRED'),
  ]);
  started();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(vi.mocked(h.deps.startInput).mock.calls.length).toBe(1);
  await failing;
  expect(h.controller.state?.controlling).toBe(false);
});

it('rejects a queued media control start whose caller already gave up waiting', async () => {
  const h = harness(),
    { lease } = await h.start();
  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  let fail!: (error: Error) => void;
  h.deps.startInput = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
  );
  h.deps.videoBackground = vi.fn();
  try {
    const starting = h.controller.request('phone', { op: 'control', lease, enabled: true }, 'media');
    await Promise.resolve();
    const waiting = h.controller.request('phone', { op: 'control', lease, enabled: true }, 'media');
    await Promise.resolve();
    now = 1_000 + 8_001;
    fail(new Error('DESKTOP_INPUT_UNAVAILABLE'));
    await expect(starting).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    await expect(waiting).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    expect(vi.mocked(h.deps.startInput).mock.calls.length).toBe(1);
  } finally {
    clock.mockRestore();
  }
});

it('keeps a queued relay control start waiting past the media channel budget', async () => {
  const h = harness(),
    { lease } = await h.start();
  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  let fail!: (error: Error) => void;
  let attempts = 0;
  h.deps.startInput = vi.fn(() => {
    attempts += 1;
    if (attempts === 1)
      return new Promise<void>((_resolve, reject) => {
        fail = reject;
      });
    return Promise.resolve();
  });
  h.deps.videoBackground = vi.fn();
  try {
    const starting = h.controller.request('phone', { op: 'control', lease, enabled: true });
    await Promise.resolve();
    const waiting = h.controller.request('phone', { op: 'control', lease, enabled: true });
    await Promise.resolve();
    now = 1_000 + 8_001;
    fail(new Error('DESKTOP_INPUT_UNAVAILABLE'));
    await expect(starting).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    await expect(waiting).resolves.toMatchObject({ controlling: true });
    expect(vi.mocked(h.deps.startInput).mock.calls.length).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

describe('automatic control (autoControl)', () => {
  function viewerDisplay(h: ReturnType<typeof harness>) {
    h.deps.createViewerDisplay = vi.fn(async () => ({
      displayId: 'viewer',
      resize: async (width: number, height: number) => ({
        id: 'viewer',
        name: 'Viewer',
        width,
        height,
      }),
      restore: async () => ({ id: '1', name: 'Main', width: 1920, height: 1080 }),
      dispose: vi.fn(),
    }));
  }
  it('advertises it only when this computer can take input', async () => {
    const h = harness();
    expect(await h.controller.request('phone', { op: 'capabilities' })).toMatchObject({
      autoControl: true,
    });
    const caps = h.deps.capabilities;
    h.deps.capabilities = async () => ({ ...(await caps()), canControl: false });
    expect(await h.controller.request('phone', { op: 'capabilities' })).toMatchObject({
      autoControl: false,
    });
  });
  it('grants control with the lease without a separate control request', async () => {
    const h = harness();
    const lease = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as RemoteDesktopLease;
    expect(lease.controlling).toBe(true);
    expect(h.deps.startInput).toHaveBeenCalledExactlyOnceWith('1');
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: true });
    h.controller.input(lease.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
    expect(h.deps.input).toHaveBeenCalledOnce();
  });
  it('still starts view only without the flag', async () => {
    const h = harness();
    expect((await h.start()).controlling).toBe(false);
    expect(h.deps.startInput).not.toHaveBeenCalled();
  });
  it('keeps the lease view only when input cannot start, so the viewer can ask and see why', async () => {
    const h = harness();
    vi.mocked(h.deps.startInput).mockRejectedValueOnce(new Error('DESKTOP_INPUT_UNSUPPORTED'));
    const lease = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as RemoteDesktopLease;
    expect(lease.controlling).toBe(false);
    expect(h.controller.state).toEqual({ peer: 'phone', controlling: false });
    await expect(
      h.controller.request('phone', { op: 'control', lease: lease.lease, enabled: true }),
    ).resolves.toEqual({ controlling: true });
  });
  it('restarts input on the new geometry within a display change', async () => {
    const h = harness();
    viewerDisplay(h);
    const { lease } = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as RemoteDesktopLease;
    vi.mocked(h.deps.startInput).mockClear();
    const fitted = (await h.controller.request('phone', {
      op: 'viewerDisplay',
      lease,
      width: 1280,
      height: 640,
      control: true,
    })) as RemoteDesktopLease;
    expect(fitted).toMatchObject({ controlling: true, display: { width: 1280, height: 640 } });
    expect(h.deps.startInput).toHaveBeenCalledExactlyOnceWith('viewer');
    const restored = (await h.controller.request('phone', {
      op: 'restoreViewerDisplay',
      lease,
      control: true,
    })) as RemoteDesktopLease;
    expect(restored).toMatchObject({ controlling: true, display: { id: '1' } });
    const plain = (await h.controller.request('phone', {
      op: 'viewerDisplay',
      lease,
      width: 1280,
      height: 640,
    })) as RemoteDesktopLease;
    expect(plain.controlling).toBe(false);
  });
  it('grants control after a temporary system resolution', async () => {
    const h = harness();
    h.deps.displayModes = vi.fn(async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 3840, height: 2160, current: false },
    ]);
    h.deps.resolution = vi.fn(async () => {});
    const { lease } = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as RemoteDesktopLease;
    const result = (await h.controller.request('phone', {
      op: 'resolution',
      lease,
      modeId: '2',
      temporary: true,
      control: true,
    })) as RemoteDesktopLease;
    expect(result).toMatchObject({ controlling: true, display: { width: 3840 } });
    expect(h.controller.state?.controlling).toBe(true);
  });
});

describe('host-enforced idle lock', () => {
  async function setup(minutes: number | undefined = 1) {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {});
    const { lease } = await h.controller.request('phone', {
      op: 'start', displayId: '1', control: true,
      ...(minutes === undefined ? {} : { idleTimeoutMinutes: minutes }),
    }) as RemoteDesktopLease;
    const keepAlive = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 3000) {
        h.advance(3000);
        await h.controller.request('phone', { op: 'heartbeat', lease });
      }
    };
    return { ...h, lease, keepAlive };
  }
  it('expires despite heartbeats and release cleanup, and only an explicit reconnect clears it', async () => {
    const h = await setup();
    await h.keepAlive(57000);
    h.controller.input(h.lease, 1, [{ kind: 'release' }]);
    h.advance(3000);
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: h.lease })).rejects.toThrow('DESKTOP_IDLE_TIMEOUT');
    await h.controller.stop();
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
    expect(h.controller.state).toBeNull();
    await expect(h.controller.request('phone', { op: 'start', displayId: '1', resume: true })).rejects.toThrow('DESKTOP_IDLE_TIMEOUT');
    await expect(h.controller.request('phone', { op: 'start', displayId: '1' })).resolves.toHaveProperty('lease');
  });
  it('renews only on real input, preserves elapsed time on recovery, and expires at the new deadline', async () => {
    const h = await setup();
    await h.keepAlive(30000);
    h.controller.input(h.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
    await h.keepAlive(27000);
    const resumed = await h.controller.request('phone', { op: 'start', displayId: '1', resume: true, idleTimeoutMinutes: 1 }) as RemoteDesktopLease;
    for (let i = 0; i < 10; i++) {
      h.advance(3000);
      await h.controller.request('phone', { op: 'heartbeat', lease: resumed.lease, idleTimeoutMinutes: 1 });
    }
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    h.advance(3000);
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: resumed.lease })).rejects.toThrow('DESKTOP_IDLE_TIMEOUT');
    await h.controller.stop();
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
  });
  it('locks on lost heartbeat and forbids unattended recovery even when ordinary exit lock is off', async () => {
    const h = await setup();
    h.advance(12000);
    h.controller.tick();
    await h.controller.stop();
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
    await expect(h.controller.request('phone', { op: 'start', displayId: '1', resume: true })).rejects.toThrow('DESKTOP_STOPPED');
  });
  it.each([
    ['covered', true, 'resolves'],
    ['covered', false, 'DESKTOP_STOPPED'],
    [undefined, true, 'DESKTOP_STOPPED'],
  ] as const)('after a lost heartbeat protected as %s (cover up: %s), resume %s', async (outcome, coverUp, expected) => {
    const h = await setup();
    h.deps.protectOnExit = vi.fn(async () => outcome);
    h.deps.exitCoverUp = () => coverUp;
    h.advance(12000);
    h.controller.tick();
    await h.controller.stop();
    expect(h.deps.protectOnExit).toHaveBeenCalledOnce();
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    const resumed = h.controller.request('phone', { op: 'start', displayId: '1', resume: true });
    if (expected === 'resolves') await expect(resumed).resolves.toHaveProperty('lease');
    else await expect(resumed).rejects.toThrow(expected);
  });
  it.each([0, undefined])('keeps disabled/legacy policy %s unchanged', async (minutes) => {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {});
    const { lease } = await h.controller.request('phone', { op: 'start', displayId: '1', ...(minutes === undefined ? {} : { idleTimeoutMinutes: minutes }) }) as RemoteDesktopLease;
    for (let i = 0; i < 21; i++) {
      h.advance(3000);
      await h.controller.request('phone', { op: 'heartbeat', lease });
    }
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    expect(h.controller.state).not.toBeNull();
  });
  it('follows the host away time, keeps the lease while covered work runs, then ends covered', async () => {
    const h = harness();
    const policy = { awayAfterMs: 120_000, keepWhileWorking: false };
    h.deps.lockScreen = vi.fn(async () => {});
    h.deps.protectOnExit = vi.fn(async () => {});
    h.deps.hostIdle = () => policy;
    h.deps.exitProtection = () => 'privacy-screen';
    expect(await h.controller.request('phone', { op: 'capabilities' })).toMatchObject({
      hostIdle: true,
      exitProtection: 'privacy-screen',
    });
    const { lease } = (await h.controller.request('phone', {
      op: 'start', displayId: '1', control: true, idleTimeoutMinutes: 1, lockOnExit: false,
    })) as RemoteDesktopLease;
    const keepAlive = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 3000) {
        h.advance(3000);
        await h.controller.request('phone', { op: 'heartbeat', lease, idleTimeoutMinutes: 1 });
      }
    };
    await keepAlive(90_000);
    h.controller.input(lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
    policy.keepWhileWorking = true;
    await keepAlive(300_000);
    policy.keepWhileWorking = false;
    await keepAlive(117_000);
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    h.advance(3000);
    await expect(h.controller.request('phone', { op: 'heartbeat', lease })).rejects.toThrow(
      'DESKTOP_IDLE_TIMEOUT',
    );
    await h.controller.stop();
    expect(h.deps.protectOnExit).toHaveBeenCalledOnce();
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_IDLE_TIMEOUT');
  });
  it('starts a fresh countdown when enabling a policy on an existing connection', async () => {
    const h = await setup(0);
    await h.keepAlive(60000);
    await h.controller.request('phone', { op: 'heartbeat', lease: h.lease, idleTimeoutMinutes: 1 });
    await h.keepAlive(57000);
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    h.advance(3000);
    h.controller.tick();
    await h.controller.stop();
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
  });
});

describe('multi-device takeover and input recovery races', () => {
  it('allows takeover to complete when the evicted peer drops control or stops mid-capabilities', async () => {
    for (const evictedAction of ['control', 'release', 'stop'] as const) {
      const h = harness();
      const first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      const originalCaps = h.deps.capabilities;
      const baseCaps = await originalCaps();
      let resolveCaps!: (value: typeof baseCaps) => void;
      h.deps.capabilities = vi.fn(
        () =>
          new Promise<typeof baseCaps>((resolve) => {
            resolveCaps = resolve;
          }),
      );
      const takeover = h.controller.request('other', {
        op: 'start',
        displayId: '1',
        takeover: true,
      }) as Promise<{ lease: string }>;
      await Promise.resolve();
      if (evictedAction === 'control') {
        await h.controller.request('phone', {
          op: 'control',
          lease: first.lease,
          enabled: false,
        });
      } else if (evictedAction === 'release') {
        await h.controller.releaseControl();
      } else {
        await h.controller.request('phone', { op: 'stop', lease: first.lease });
      }
      h.deps.capabilities = originalCaps;
      resolveCaps(baseCaps);
      const next = await takeover;
      expect(next.lease).not.toBe(first.lease);
      expect(h.controller.state).toEqual({ peer: 'other', controlling: false });
      await h.controller.request('other', { op: 'control', lease: next.lease, enabled: true });
      expect(h.controller.state).toEqual({ peer: 'other', controlling: true });
    }
  });
  it('waits for evicted safety cleanup before activating a takeover lease', async () => {
    const h = harness();
    let finishMuteRestore!: () => void;
    h.deps.stopHostMute = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishMuteRestore = resolve;
        }),
    );
    const first = await h.start();
    await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
    let resolved = false;
    const takeover = (
      h.controller.request('other', { op: 'start', displayId: '1', takeover: true }) as Promise<{
        lease: string;
      }>
    ).then((lease) => {
      resolved = true;
      return lease;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.deps.stopHostMute).toHaveBeenCalledOnce();
    expect(resolved).toBe(false);
    expect(h.controller.state).toBeNull();
    finishMuteRestore();
    const next = await takeover;
    expect(resolved).toBe(true);
    expect(h.controller.state).toEqual({ peer: 'other', controlling: false });
    expect(h.controller.hasLease(next.lease)).toBe(true);
  });
  it.each([true, false])(
    'coalesces concurrent heartbeat and control requests with in-flight input recovery (succeeds=%s)',
    async (succeeds) => {
      const h = harness();
      const { lease } = await h.start();
      await h.controller.request('phone', { op: 'control', lease, enabled: true });
      let resolveStart!: () => void;
      let rejectStart!: (error: Error) => void;
      vi.mocked(h.deps.startInput).mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            resolveStart = resolve;
            rejectStart = reject;
          }),
      );
      const recovery = h.controller.releaseControl(true);
      await Promise.resolve();
      const heartbeat = h.controller.request('phone', { op: 'heartbeat', lease });
      const reclaim = h.controller.request('phone', { op: 'control', lease, enabled: true });
      if (succeeds) {
        resolveStart();
        await recovery;
        await expect(heartbeat).resolves.toEqual({ controlling: true });
        await expect(reclaim).resolves.toEqual({ controlling: true });
        expect(h.deps.startInput).toHaveBeenCalledTimes(2);
      } else {
        rejectStart(new Error('DESKTOP_INPUT_UNAVAILABLE'));
        await recovery;
        await expect(heartbeat).resolves.toEqual({ controlling: false });
        await expect(reclaim).resolves.toEqual({ controlling: true });
        expect(h.deps.startInput).toHaveBeenCalledTimes(3);
      }
    },
  );
  it('unblocks heartbeat waiting on input recovery when the session stops', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    vi.mocked(h.deps.startInput).mockImplementationOnce(() => new Promise<void>(() => {}));
    const recovery = h.controller.releaseControl(true);
    await Promise.resolve();
    const heartbeat = h.controller.request('phone', { op: 'heartbeat', lease });
    h.controller.stopByUser();
    await expect(heartbeat).rejects.toThrow('DESKTOP_STOPPED');
    void recovery;
  });
  it.each(['desktop', 'screen'] as const)(
    'waits for in-flight old-peer safety cleanup when the old peer stops before takeover activates (%s)',
    async (kind) => {
      const h = harness();
      let finishMuteRestore!: () => void;
      h.deps.stopHostMute = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishMuteRestore = resolve;
          }),
      );
      if (kind === 'screen') {
        h.deps.liveScreens = {
          list: async () => [],
          open: vi.fn(async () => ({
            screen: {
              plugin: 'plugin',
              id: 'screen-1',
              name: 'Device',
              platform: 'ios' as const,
              cornerRadius: 0,
              maxTouches: 5,
              keyboard: false,
              buttons: [],
            },
            width: 390,
            height: 844,
          })),
          close: vi.fn(),
        };
      }
      const first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      let resolveCaps!: (value: Awaited<ReturnType<typeof h.deps.capabilities>>) => void;
      const originalCaps = h.deps.capabilities;
      const baseCaps = await originalCaps();
      if (kind === 'desktop') {
        h.deps.capabilities = vi.fn(
          () =>
            new Promise<typeof baseCaps>((resolve) => {
              resolveCaps = resolve;
            }),
        );
      }
      let resolved = false;
      const oldStopping =
        kind === 'screen'
          ? h.controller.request('phone', { op: 'stop', lease: first.lease })
          : undefined;
      const takeover = (
        kind === 'desktop'
          ? (h.controller.request('other', {
              op: 'start',
              displayId: '1',
              takeover: true,
              control: true,
            }) as Promise<{ lease: string; controlling: boolean }>)
          : (h.controller.request('other', {
              op: 'start',
              displayId: 'live-screen:screen-1',
              screen: { plugin: 'plugin', id: 'screen-1' },
              takeover: true,
            }) as Promise<{ lease: string; controlling: boolean }>)
      ).then((lease) => {
        resolved = true;
        return lease;
      });
      const midDesktopStop =
        kind === 'desktop'
          ? h.controller.request('phone', { op: 'stop', lease: first.lease })
          : undefined;
      if (kind === 'desktop') {
        await Promise.resolve();
        h.deps.capabilities = originalCaps;
        resolveCaps(baseCaps);
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(h.deps.stopHostMute).toHaveBeenCalledOnce();
      expect(resolved).toBe(false);
      expect(h.controller.state).toBeNull();
      expect(h.deps.startInput).toHaveBeenCalledTimes(1);
      if (kind === 'screen') expect(h.deps.liveScreens!.open).not.toHaveBeenCalled();

      finishMuteRestore();
      const next = await takeover;
      await oldStopping;
      await midDesktopStop;
      expect(resolved).toBe(true);
      expect(h.controller.hasLease(next.lease)).toBe(true);
      if (kind === 'desktop') {
        expect(next.controlling).toBe(true);
        expect(h.deps.startInput).toHaveBeenCalledTimes(2);
      }
    },
  );
  it.each(['control', 'presentation'] as const)(
    'does not let a queued control:true override a subsequent %s release during input recovery',
    async (explicitRelease) => {
      for (const waitBeforeRelease of [false, true]) {
        const h = harness();
        const { lease } = await h.start();
        await h.controller.request('phone', { op: 'control', lease, enabled: true });
        if (waitBeforeRelease) {
          vi.mocked(h.deps.startInput).mockImplementationOnce(() => new Promise<void>(() => {}));
        }
        const recovery = h.controller.releaseControl(true);
        if (waitBeforeRelease) await Promise.resolve();
        const enable = h.controller.request('phone', { op: 'control', lease, enabled: true });
        const release =
          explicitRelease === 'control'
            ? h.controller.request('phone', { op: 'control', lease, enabled: false })
            : h.controller.request('phone', { op: 'presentation', lease, enabled: true });
        await expect(release).resolves.toEqual({ controlling: false });
        await expect(enable).resolves.toEqual({ controlling: false });
        if (!waitBeforeRelease) await recovery;
        expect(h.controller.state).toEqual({ peer: 'phone', controlling: false });
        expect(h.deps.startInput).toHaveBeenCalledTimes(waitBeforeRelease ? 2 : 1);
      }
    },
  );
  it.each(['desktop', 'screen'] as const)(
    'waits for in-flight old-peer safety cleanup on a plain new connection (%s)',
    async (kind) => {
      const h = harness();
      let finishMuteRestore!: () => void;
      h.deps.stopHostMute = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishMuteRestore = resolve;
          }),
      );
      if (kind === 'screen') {
        h.deps.liveScreens = {
          list: async () => [],
          open: vi.fn(async () => ({
            screen: {
              plugin: 'plugin',
              id: 'screen-1',
              name: 'Device',
              platform: 'ios' as const,
              cornerRadius: 0,
              maxTouches: 5,
              keyboard: false,
              buttons: [],
            },
            width: 390,
            height: 844,
          })),
          close: vi.fn(),
        };
      }
      const first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      const oldStopping = h.controller.request('phone', { op: 'stop', lease: first.lease });
      expect(h.controller.state).toBeNull();
      let resolved = false;
      const nextStart = (
        kind === 'desktop'
          ? (h.controller.request('other', {
              op: 'start',
              displayId: '1',
              control: true,
            }) as Promise<{ lease: string; controlling: boolean }>)
          : (h.controller.request('other', {
              op: 'start',
              displayId: 'live-screen:screen-1',
              screen: { plugin: 'plugin', id: 'screen-1' },
            }) as Promise<{ lease: string; controlling: boolean }>)
      ).then((lease) => {
        resolved = true;
        return lease;
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(h.deps.stopHostMute).toHaveBeenCalledOnce();
      expect(resolved).toBe(false);
      expect(h.controller.state).toBeNull();
      expect(h.deps.startInput).toHaveBeenCalledTimes(1);
      if (kind === 'screen') expect(h.deps.liveScreens!.open).not.toHaveBeenCalled();

      finishMuteRestore();
      const next = await nextStart;
      await oldStopping;
      expect(resolved).toBe(true);
      expect(h.controller.hasLease(next.lease)).toBe(true);
      if (kind === 'desktop') {
        expect(next.controlling).toBe(true);
        expect(h.deps.startInput).toHaveBeenCalledTimes(2);
      } else {
        expect(h.deps.liveScreens!.open).toHaveBeenCalledOnce();
      }
    },
  );
  it.each(['desktop', 'screen'] as const)(
    'rechecks cancellation while a plain new connection waits for old safety cleanup (%s)',
    async (kind) => {
      const h = harness();
      let finishMuteRestore!: () => void;
      h.deps.stopHostMute = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishMuteRestore = resolve;
          }),
      );
      if (kind === 'screen') {
        h.deps.liveScreens = {
          list: async () => [],
          open: vi.fn(async () => ({
            screen: {
              plugin: 'plugin',
              id: 'screen-1',
              name: 'Device',
              platform: 'ios' as const,
              cornerRadius: 0,
              maxTouches: 5,
              keyboard: false,
              buttons: [],
            },
            width: 390,
            height: 844,
          })),
          close: vi.fn(),
        };
      }
      const first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      const oldStopping = h.controller.request('phone', { op: 'stop', lease: first.lease });
      const nextStart =
        kind === 'desktop'
          ? h.controller.request('other', { op: 'start', displayId: '1', control: true })
          : h.controller.request('other', {
              op: 'start',
              displayId: 'live-screen:screen-1',
              screen: { plugin: 'plugin', id: 'screen-1' },
            });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await h.controller.stop('other', false, 'peer-offline');
      finishMuteRestore();
      await expect(nextStart).rejects.toThrow(
        kind === 'desktop' ? 'DESKTOP_DISABLED' : 'DESKTOP_LEASE_EXPIRED',
      );
      await oldStopping;
      expect(h.controller.state).toBeNull();
      expect(h.deps.startInput).toHaveBeenCalledTimes(1);
      if (kind === 'screen') expect(h.deps.liveScreens!.open).not.toHaveBeenCalled();
    },
  );
  it('cancels a pending takeover when local privacy exit is confirmed with lock-on-exit enabled', async () => {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {});
    const first = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      lockOnExit: true,
    })) as { lease: string };
    await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
    let resolveCaps!: (value: Awaited<ReturnType<typeof h.deps.capabilities>>) => void;
    const originalCaps = h.deps.capabilities;
    const baseCaps = await originalCaps();
    h.deps.capabilities = vi.fn(
      () =>
        new Promise<typeof baseCaps>((resolve) => {
          resolveCaps = resolve;
        }),
    );
    const takeover = h.controller.request('other', {
      op: 'start',
      displayId: '1',
      takeover: true,
      control: true,
    });
    await Promise.resolve();
    await h.controller.stopPrivacyByUser();
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
    expect(h.controller.state).toBeNull();
    h.deps.capabilities = originalCaps;
    resolveCaps(baseCaps);
    await expect(takeover).rejects.toThrow('DESKTOP_DISABLED');
    expect(h.controller.state).toBeNull();
    expect(h.deps.startInput).toHaveBeenCalledTimes(1);
  });
  it('refreshes restored display geometry when display restoration finishes during takeover cleanup', async () => {
    const h = harness();
    let modeId = '1';
    const sizes: Record<string, { width: number; height: number }> = {
      '1': { width: 1920, height: 1080 },
      '2': { width: 900, height: 1600 },
    };
    const baseCaps = await h.deps.capabilities();
    h.deps.capabilities = vi.fn(async () => ({
      ...baseCaps,
      displays: [{ id: '1', name: 'Main', ...sizes[modeId] }],
    }));
    h.deps.displayModes = async () => [
      { id: '1', width: 1920, height: 1080, current: modeId === '1' },
      { id: '2', width: 900, height: 1600, current: modeId === '2' },
    ];
    h.deps.resolution = vi.fn(async (_display, mode, beforeChange) => {
      beforeChange();
      modeId = mode;
    });
    const first = await h.start();
    await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
    await h.controller.request('phone', {
      op: 'resolution',
      lease: first.lease,
      modeId: '2',
      temporary: true,
    });
    expect(modeId).toBe('2');
    let finishMuteRestore!: () => void;
    h.deps.stopHostMute = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishMuteRestore = resolve;
        }),
    );
    const takeover = h.controller.request('other', {
      op: 'start',
      displayId: '1',
      takeover: true,
    }) as Promise<{ lease: string; display: { width: number; height: number } }>;
    await vi.waitFor(() => expect(modeId).toBe('1'));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    finishMuteRestore();
    const next = await takeover;
    expect(next.display).toMatchObject({ width: 1920, height: 1080 });
    expect(h.controller.hasLease(next.lease)).toBe(true);
  });
  it.each(['capture-stop', 'capture-exited', 'disabled', 'display-changed', 'input-failed'] as const)(
    'cancels a pending takeover on any global stop reason (%s)',
    async (reason) => {
      const h = harness();
      const first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      let resolveCaps!: (value: Awaited<ReturnType<typeof h.deps.capabilities>>) => void;
      const originalCaps = h.deps.capabilities;
      const baseCaps = await originalCaps();
      h.deps.capabilities = vi.fn(
        () =>
          new Promise<typeof baseCaps>((resolve) => {
            resolveCaps = resolve;
          }),
      );
      const takeover = h.controller.request('other', {
        op: 'start',
        displayId: '1',
        takeover: true,
        control: true,
      });
      await Promise.resolve();
      await h.controller.stop(undefined, false, reason);
      expect(h.controller.state).toBeNull();
      h.deps.capabilities = originalCaps;
      resolveCaps(baseCaps);
      await expect(takeover).rejects.toThrow('DESKTOP_DISABLED');
      expect(h.controller.state).toBeNull();
      expect(h.deps.startInput).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['rotated', 'removed'] as const)(
    'revalidates display geometry after takeover cleanup when the physical monitor is %s',
    async (change) => {
      const h = harness();
      let displays = [{ id: '1', name: 'Main', width: 1920, height: 1080 }];
      const baseCaps = await h.deps.capabilities();
      h.deps.capabilities = vi.fn(async () => ({ ...baseCaps, displays }));
      const first = await h.start();
      await h.controller.request('phone', { op: 'control', lease: first.lease, enabled: true });
      let finishMuteRestore!: () => void;
      h.deps.stopHostMute = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishMuteRestore = resolve;
          }),
      );
      const takeover = h.controller.request('other', {
        op: 'start',
        displayId: '1',
        takeover: true,
        control: true,
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(h.deps.stopHostMute).toHaveBeenCalledOnce();
      expect(h.controller.state).toBeNull();
      displays =
        change === 'rotated' ? [{ id: '1', name: 'Main', width: 900, height: 1600 }] : [];
      finishMuteRestore();
      if (change === 'rotated') {
        const next = (await takeover) as {
          lease: string;
          controlling: boolean;
          display: { width: number; height: number };
        };
        expect(next.display).toMatchObject({ width: 900, height: 1600 });
        expect(next.controlling).toBe(true);
        expect(h.controller.hasLease(next.lease)).toBe(true);
      } else {
        await expect(takeover).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
        expect(h.controller.state).toBeNull();
        expect(h.deps.startInput).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('advertises switchInputSource when wired and forwards requests while controlling', async () => {
    const h = harness();
    await expect(h.controller.request('phone', { op: 'capabilities' })).resolves.not.toMatchObject({
      switchInputSource: true,
    });
    const switchInputSource = vi.fn(async () => true);
    h.deps.switchInputSource = switchInputSource;
    await expect(h.controller.request('phone', { op: 'capabilities' })).resolves.toMatchObject({
      switchInputSource: true,
    });
    const { lease } = await h.start();
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease }),
    ).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease }),
    ).resolves.toEqual({ switched: true });
    expect(switchInputSource).toHaveBeenCalledOnce();
    switchInputSource.mockResolvedValueOnce(false);
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease }),
    ).resolves.toEqual({ switched: false });
  });

  it('rejects switchInputSource with DESKTOP_INPUT_UNSUPPORTED when host lacks a switcher', async () => {
    const h = harness();
    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease }),
    ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
  });
});

describe('protected Windows desktop startup', () => {
  const start = { op: 'start', displayId: '1', control: true, privacyScreenOnStart: true };
  function guarded() {
    const h = harness();
    const capabilities = h.deps.capabilities;
    h.deps.capabilities = async () => ({
      ...await capabilities(), platform: 'win32', privacyScreen: true, privacyScreenOnStart: true,
    });
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = vi.fn();
    h.deps.lockScreen = vi.fn(async () => {});
    return h;
  }

  it('publishes no lease or media before cover and input both finish', async () => {
    const { deps, controller } = guarded();
    let cover!: () => void;
    let input!: () => void;
    deps.privacyScreen = vi.fn(() => new Promise<void>(resolve => { cover = resolve; }));
    deps.startInput = vi.fn(() => new Promise<void>(resolve => { input = resolve; }));
    const observed: unknown[] = [];
    deps.changed = () => observed.push(controller.state);
    const result = controller.request('phone', start);
    await new Promise(resolve => setImmediate(resolve));
    expect(controller.state).toBeNull();
    expect(deps.startInput).not.toHaveBeenCalled();
    expect(deps.privacyScreen).toHaveBeenCalledWith(true, expect.any(Function), 'protected-start');
    expect(controller.privacyActive).toBe(false);
    cover();
    await new Promise(resolve => setImmediate(resolve));
    expect(controller.leaseId).toBeNull();
    expect(observed).toEqual([]);
    for (const op of ['control', 'frame', 'offer']) {
      await expect(controller.request('phone', {
        op, lease: 'pending', enabled: true, sdp: 'v=0\r\n', attemptId: 'attempt',
      }, 'media')).rejects.toThrow();
    }
    expect(() => controller.input('pending', 1, [])).toThrow();
    expect(deps.input).not.toHaveBeenCalled();
    expect(deps.frame).not.toHaveBeenCalled();
    expect(deps.offer).not.toHaveBeenCalled();
    input();
    await expect(result).resolves.toMatchObject({ controlling: true, privacyActive: true });
    expect(controller.privacyActive).toBe(true);
    expect(observed).toEqual([{ peer: 'phone', controlling: true }]);
  });

  it.each([undefined, false])('cannot promote a manual-only privacy provider to protected start (%s)', async (intent) => {
    const { deps, controller } = guarded();
    const capabilities = deps.capabilities;
    deps.capabilities = async () => ({ ...await capabilities(), privacyScreenOnStart: intent });
    const response = await controller.request('phone', { op: 'capabilities' });
    expect(response).toMatchObject({ privacyScreen: true });
    expect(response).not.toHaveProperty('privacyScreenOnStart');
    await expect(controller.request('phone', start)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(deps.privacyScreen).not.toHaveBeenCalled();
    expect(deps.startInput).not.toHaveBeenCalled();
    expect(controller.state).toBeNull();
  });

  it('requires Windows capability, provider, control and authorization', async () => {
    for (const override of [{ platform: 'darwin' }, { privacyScreen: false }, { canControl: false }, { enabled: false }]) {
      const { deps, controller } = guarded();
      const caps = deps.capabilities;
      deps.capabilities = async () => ({ ...await caps(), ...override, privacyScreenOnStart: true });
      expect(await controller.request('phone', { op: 'capabilities' })).not.toHaveProperty('privacyScreenOnStart', true);
      await expect(controller.request('phone', start)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
      expect(deps.startInput).not.toHaveBeenCalled();
    }
    const { deps, controller } = guarded();
    deps.privacyScreen = undefined;
    await expect(controller.request('phone', start)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  });

  it.each(['revoke', 'stop', 'loss', 'timeout', 'input', 'cover'])('fails closed on %s', async mode => {
    vi.useFakeTimers();
    try {
      const { controller, deps, revoke } = guarded();
      let finish!: () => void;
      let current!: () => boolean;
      deps.privacyScreen = vi.fn(async (_enabled, valid) => {
        current = valid;
        if (mode === 'cover') throw new Error('private');
        if (mode !== 'input') await new Promise<void>(resolve => { finish = resolve; });
      });
      if (mode === 'input') deps.startInput = async () => { throw new Error('not available'); };
      const failed = expect(controller.request('phone', start)).rejects.toThrow(
        mode === 'timeout' ? 'DESKTOP_PRIVACY_TIMEOUT' : 'DESKTOP_PRIVACY_UNAVAILABLE',
      );
      await vi.advanceTimersByTimeAsync(0);
      if (mode === 'revoke') revoke();
      if (mode === 'stop') await controller.stop('phone');
      if (mode === 'loss') await controller.privacyFailed();
      await vi.advanceTimersByTimeAsync(8000);
      await failed;
      finish?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(current()).toBe(false);
      expect(controller.state).toBeNull();
      expect(deps.lockScreen).not.toHaveBeenCalled();
      expect(deps.stopPrivacyScreen).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps protection on control loss and refuses downgrade or display mutation', async () => {
    const { controller, deps } = guarded();
    const { lease } = await controller.request('phone', start) as RemoteDesktopLease;
    const call = (op: string, enabled: boolean) => controller.request('phone', { op, lease, enabled });
    await expect(controller.request('phone', {
      op: 'switchDisplay', displayId: '2', lease,
    })).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    await expect(controller.request('phone', {
      op: 'start', displayId: '1', takeover: true,
    }, 'media')).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    await expect(call('privacyScreen', false)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    await expect(call('privacyScreen', true)).resolves.toEqual({ enabled: true });
    await expect(controller.request('phone', { op: 'start', displayId: '1', resume: true })).rejects.toThrow();
    await call('control', false);
    await call('control', true);
    expect(deps.stopPrivacyScreen).not.toHaveBeenCalled();
    await controller.privacyFailed();
    expect(controller.state).toBeNull();
    expect(deps.lockScreen).not.toHaveBeenCalled();
  });

  it('rejects concurrent takeover and ignores a late acknowledgement after cancellation', async () => {
    const { controller, deps } = guarded();
    let finish!: () => void;
    let valid!: () => boolean;
    deps.privacyScreen = async (_, current) => {
      valid = current;
      await new Promise<void>(resolve => { finish = resolve; });
    };
    const pending = controller.request('phone', start);
    await new Promise(resolve => setImmediate(resolve));
    await expect(controller.request('other', { ...start, takeover: true })).rejects.toThrow('DESKTOP_BUSY');
    controller.signalingLost('phone');
    await expect(pending).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    deps.privacyScreen = async () => {};
    const next = await controller.request('other', start) as RemoteDesktopLease;
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect(valid()).toBe(false);
    expect(controller.hasLease(next.lease)).toBe(true);
    expect(deps.startInput).toHaveBeenCalledOnce();
    expect(deps.stopPrivacyScreen).toHaveBeenCalledOnce();
  });

  it('never replies with a stale lease if publication synchronously ends the session', async () => {
    const { controller, deps } = guarded();
    deps.changed = () => {
      if (controller.state) void controller.privacyFailed();
    };
    await expect(controller.request('phone', start)).rejects.toThrow('DESKTOP_STOPPED');
    expect(controller.state).toBeNull();
    expect(deps.stopVideo).toHaveBeenCalledOnce();
    expect(deps.stopPrivacyScreen).toHaveBeenCalledOnce();
    expect(vi.mocked(deps.stopVideo).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.stopPrivacyScreen!).mock.invocationCallOrder[0],
    );
  });

  it('requires a fresh cover for resume and takeover, and never offers an old frame', async () => {
    const { controller, deps } = guarded();
    const first = await controller.request('phone', start) as RemoteDesktopLease;
    const next = await controller.request('phone', { ...start, resume: true }) as RemoteDesktopLease;
    expect(controller.hasLease(first.lease)).toBe(false);
    const third = await controller.request('other', { ...start, takeover: true }) as RemoteDesktopLease;
    expect(controller.hasLease(next.lease)).toBe(false);
    expect(controller.hasLease(third.lease)).toBe(true);
    expect(deps.privacyScreen).toHaveBeenCalledTimes(3);
    await expect(controller.request('phone', { op: 'frame', lease: next.lease })).rejects.toThrow();
    expect(deps.frame).not.toHaveBeenCalled();
    await controller.stop('other', false);
    await expect(controller.request('other', {
      op: 'start', resume: true, displayId: '1',
    })).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    await expect(controller.request('other', {
      op: 'start', displayId: '1',
    })).resolves.toMatchObject({ controlling: false });
  });
});

describe('multi-display concurrent leases', () => {
  const twoDisplays = [
    { id: '1', name: 'Main', width: 1920, height: 1080 },
    { id: '2', name: 'Side', width: 2560, height: 1440 },
  ];

  function multiHarness(displays = twoDisplays) {
    let now = 10_000;
    const h = harness();
    h.deps.multiDisplay = true;
    h.deps.now = () => now;
    h.deps.lockScreen = vi.fn(async () => {});
    h.deps.capabilities = vi.fn(async () => ({
      version: 1 as const,
      enabled: true,
      canControl: true,
      platform: 'win32',
      lockOnExit: true,
      idleLock: true,
      displays,
    }));
    return { ...h, advance: (ms: number) => { now += ms; } };
  }

  it('advertises multiDisplay only when enabled and more than one display exists', async () => {
    const h = multiHarness();
    const caps = (await h.controller.request('viewer', { op: 'capabilities' })) as { multiDisplay?: boolean };
    expect(caps.multiDisplay).toBe(true);

    const single = multiHarness([twoDisplays[0]]);
    const singleCaps = (await single.controller.request('viewer', { op: 'capabilities' })) as { multiDisplay?: boolean };
    expect(singleCaps.multiDisplay).toBeUndefined();
  });

  it('allows same-peer concurrent display leases, routes per-display input, and isolates single-lease teardown', async () => {
    const h = multiHarness();
    const [lease1, lease2] = (await Promise.all([
      h.controller.request('viewer', { op: 'start', displayId: '1', multiDisplay: true, control: true }),
      h.controller.request('viewer', { op: 'start', displayId: '2', multiDisplay: true, control: true }),
    ])) as [RemoteDesktopLease, RemoteDesktopLease];

    expect(lease1.display.id).toBe('1');
    expect(lease2.display.id).toBe('2');
    expect(lease1.controlling).toBe(true);
    expect(lease2.controlling).toBe(true);
    expect(h.controller.hasLease(lease1.lease)).toBe(true);
    expect(h.controller.hasLease(lease2.lease)).toBe(true);
    expect(h.controller.displayIds.sort()).toEqual(['1', '2']);

    await expect(
      h.controller.request('other-peer', { op: 'start', displayId: '2', multiDisplay: true }),
    ).rejects.toThrow('DESKTOP_BUSY');

    h.controller.input(lease1.lease, 1, [{ kind: 'move', x: 0.2, y: 0.3 }]);
    h.controller.input(lease2.lease, 1, [{ kind: 'move', x: 0.8, y: 0.7 }]);
    expect(h.deps.input).toHaveBeenCalledWith([{ kind: 'move', x: 0.2, y: 0.3 }], undefined, '1', lease1.lease);
    expect(h.deps.input).toHaveBeenCalledWith([{ kind: 'move', x: 0.8, y: 0.7 }], undefined, '2', lease2.lease);

    await h.controller.request('viewer', { op: 'stop', lease: lease2.lease, lockScreen: true });
    expect(h.controller.hasLease(lease2.lease)).toBe(false);
    expect(h.controller.hasLease(lease1.lease)).toBe(true);
    expect(h.deps.stopVideo).toHaveBeenCalledWith(lease2.lease);
    expect(h.deps.stopInput).toHaveBeenCalledWith(lease2.lease, '2');
    expect(h.deps.lockScreen).not.toHaveBeenCalled();

    await h.controller.request('viewer', { op: 'stop', lease: lease1.lease, lockScreen: true });
    expect(h.controller.state).toBeNull();
    expect(h.deps.lockScreen).toHaveBeenCalledTimes(1);
  });

  it('keeps manual Mac privacy on the surviving control lease after unplugging the first display', async () => {
    const { controller, deps } = multiHarness();
    const capabilities = deps.capabilities;
    deps.capabilities = async () => ({ ...await capabilities(), platform: 'darwin' });
    deps.privacyScreen = vi.fn(async () => {});
    deps.stopPrivacyScreen = vi.fn();
    deps.recheckPrivacyScreen = vi.fn(async () => {});
    const start = (displayId: string) => controller.request('viewer', {
      op: 'start', displayId, multiDisplay: true, control: true,
    }) as Promise<RemoteDesktopLease>;
    const first = await start('1');
    const second = await start('2');
    await controller.request('viewer', { op: 'privacyScreen', lease: first.lease, enabled: true });
    controller.stopDisplay('1');
    expect(controller.displayIds).toEqual(['2']);
    expect(deps.stopPrivacyScreen).not.toHaveBeenCalled();
    await controller.request('viewer', { op: 'privacyScreen', lease: second.lease, enabled: true });
    expect(deps.recheckPrivacyScreen).toHaveBeenCalledOnce();
    expect(deps.privacyScreen).toHaveBeenCalledOnce();
    controller.stopDisplay('2');
    expect(deps.stopPrivacyScreen).toHaveBeenCalledOnce();
  });

  it('keeps sibling lease alive across single-lease heartbeat expiry and shares idle activity across displays', async () => {
    const h = multiHarness();
    const lease1 = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
      idleTimeoutMinutes: 1,
    })) as RemoteDesktopLease;
    const lease2 = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
      control: true,
      idleTimeoutMinutes: 1,
    })) as RemoteDesktopLease;

    for (let step = 0; step < 7; step += 1) {
      h.advance(10_000);
      await h.controller.request('viewer', { op: 'heartbeat', lease: lease1.lease });
      await h.controller.request('viewer', { op: 'heartbeat', lease: lease2.lease });
      if (step === 3) {
        h.controller.input(lease2.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
      }
    }
    h.controller.tick();
    expect(h.controller.hasLease(lease1.lease)).toBe(true);
    expect(h.controller.hasLease(lease2.lease)).toBe(true);
    expect(h.deps.lockScreen).not.toHaveBeenCalled();

    h.advance(8_000);
    await h.controller.request('viewer', { op: 'heartbeat', lease: lease1.lease });
    h.controller.input(lease1.lease, 1, [{ kind: 'move', x: 0.4, y: 0.4 }]);

    h.advance(6_000);
    h.controller.tick();
    expect(h.controller.hasLease(lease1.lease)).toBe(true);
    expect(h.controller.hasLease(lease2.lease)).toBe(false);
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
  });

  it('rejects media-channel switchDisplay without live swap and defers stopVideo when resumeVideo fails', async () => {
    const h = multiHarness();
    h.deps.switchInput = vi.fn(async () => true);
    const lease = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    })) as RemoteDesktopLease;

    await expect(
      h.controller.request('viewer', { op: 'switchDisplay', lease: lease.lease, displayId: '2' }, 'media'),
    ).rejects.toThrow('DESKTOP_CHANNEL_UNSUPPORTED');
    expect(h.deps.stopVideo).not.toHaveBeenCalled();

    const relaySwitched = (await h.controller.request(
      'viewer',
      { op: 'switchDisplay', lease: lease.lease, displayId: '2' },
      'relay',
    )) as RemoteDesktopLease;
    expect(relaySwitched.display.id).toBe('2');
    expect(relaySwitched.videoKept).toBe(false);
    expect(h.deps.stopVideo).toHaveBeenCalledWith(lease.lease);

    vi.mocked(h.deps.stopVideo).mockClear();
    h.deps.pauseVideo = vi.fn(() => true);
    h.deps.resumeVideo = vi.fn(async () => false);
    const mediaSwitched = (await h.controller.request(
      'viewer',
      { op: 'switchDisplay', lease: lease.lease, displayId: '1' },
      'media',
    )) as RemoteDesktopLease;
    expect(mediaSwitched.display.id).toBe('1');
    expect(mediaSwitched.videoKept).toBe(false);
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
  });

  it('treats single-window multiDisplay resume and takeover as replacement rather than coexisting, and protects dual leases from non-multiDisplay resume', async () => {
    const h = multiHarness();
    let privacyEnabled = false;
    h.deps.privacyScreen = vi.fn(async () => {
      privacyEnabled = true;
    });
    h.deps.stopPrivacyScreen = vi.fn(async () => {
      privacyEnabled = false;
    });
    h.deps.capabilities = vi.fn(async () => ({
      version: 1 as const,
      enabled: true,
      canControl: true,
      platform: 'win32',
      lockOnExit: true,
      idleLock: true,
      privacyScreen: true,
      privacyScreenOnStart: true,
      displays: twoDisplays,
    }));

    const first = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    })) as RemoteDesktopLease;

    const privacyReplaced = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      takeover: true,
      control: true,
      privacyScreenOnStart: true,
    })) as RemoteDesktopLease;
    expect(privacyReplaced.lease).not.toBe(first.lease);
    expect(privacyReplaced.privacyActive).toBe(true);
    expect(privacyEnabled).toBe(true);

    const unprotectedReplaced = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      takeover: true,
      control: true,
    })) as RemoteDesktopLease;
    expect(unprotectedReplaced.privacyActive).toBeUndefined();
    expect(privacyEnabled).toBe(false);

    const second = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
      control: true,
    })) as RemoteDesktopLease;
    await expect(
      h.controller.request('viewer', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_BUSY');
    expect(h.controller.hasLease(unprotectedReplaced.lease)).toBe(true);
    expect(h.controller.hasLease(second.lease)).toBe(true);
  });

  it('guards stopLease during exit locking and keeps startQueue intact across rejected peer starts', async () => {
    const h = multiHarness([
      ...twoDisplays,
      { id: '3', name: 'Third', width: 1920, height: 1080 },
    ]);
    let releaseFirstCap!: () => void;
    let firstCap = true;
    const baseCaps = h.deps.capabilities;
    h.deps.capabilities = vi.fn(async () => {
      if (firstCap) {
        firstCap = false;
        await new Promise<void>((resolve) => {
          releaseFirstCap = resolve;
        });
      }
      return baseCaps();
    });

    const p1 = h.controller.request('viewer', { op: 'start', displayId: '1', multiDisplay: true, control: true });
    await Promise.resolve();
    await expect(
      h.controller.request('intruder', { op: 'start', displayId: '2', multiDisplay: true }),
    ).rejects.toThrow('DESKTOP_BUSY');
    const p2 = h.controller.request('viewer', { op: 'start', displayId: '2', multiDisplay: true, control: true });
    const p3 = h.controller.request('viewer', { op: 'start', displayId: '3', multiDisplay: true, control: true });
    releaseFirstCap();

    const [l1, l2, l3] = (await Promise.all([p1, p2, p3])) as [
      RemoteDesktopLease,
      RemoteDesktopLease,
      RemoteDesktopLease,
    ];
    expect([l1.display.id, l2.display.id, l3.display.id]).toEqual(['1', '2', '3']);

    let releaseLock!: () => void;
    h.deps.lockScreen = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseLock = resolve;
        }),
    );
    const stopping = h.controller.stop('viewer', true, 'user-stop');
    await Promise.resolve();
    h.controller.stopLeaseById(l1.lease);
    expect(h.controller.hasLease(l1.lease)).toBe(true);
    expect(h.controller.hasLease(l2.lease)).toBe(true);
    releaseLock();
    await stopping;
    expect(h.controller.state).toBeNull();
    expect(h.controller.hasLease(l1.lease)).toBe(false);
    expect(h.controller.hasLease(l2.lease)).toBe(false);
    expect(h.controller.hasLease(l3.lease)).toBe(false);
  });

  it.each(['stopDisplay', 'stopLeaseById'] as const)(
    'defers %s during remote forceStop lock and stops only the requested lease after lock failure',
    async (operation) => {
      const h = multiHarness();
      const [lease1, lease2] = (await Promise.all([
        h.controller.request('viewer', { op: 'start', displayId: '1', multiDisplay: true, control: true }),
        h.controller.request('viewer', { op: 'start', displayId: '2', multiDisplay: true, control: true }),
      ])) as [RemoteDesktopLease, RemoteDesktopLease];
      let entered!: () => void;
      let rejectLock!: (error: Error) => void;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      h.deps.lockScreen = vi.fn(async () => {
        entered();
        return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
      });
      const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
      await enteredPromise;
      h.deps.changed = vi.fn(() => { void h.controller.state; });
      if (operation === 'stopDisplay') h.controller.stopDisplay('1', 'display-changed');
      else h.controller.stopLeaseById(lease1.lease, 'display-changed');
      expect(h.controller.hasLease(lease1.lease)).toBe(false);
      expect(h.controller.hasLease(lease2.lease)).toBe(true);
      expect(() => h.controller.input(lease1.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }])).toThrow();
      expect(h.deps.input).not.toHaveBeenCalled();
      rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
      await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
      expect(h.controller.hasLease(lease1.lease)).toBe(false);
      expect(h.controller.hasLease(lease2.lease)).toBe(true);
      expect(() => h.controller.input(lease1.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }])).toThrow();
      h.controller.input(lease2.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
      expect(h.deps.input).toHaveBeenCalledWith(
        [{ kind: 'move', x: 0.5, y: 0.5 }],
        undefined,
        '2',
        lease2.lease,
      );
    },
  );

  it.each(['stopDisplay', 'stopLeaseById'] as const)(
    'revokes a single lease immediately when %s runs during remote forceStop lock',
    async (operation) => {
      const h = multiHarness([twoDisplays[0]]);
      const lease = (await h.controller.request('viewer', {
        op: 'start', displayId: '1', multiDisplay: true, control: true,
      })) as RemoteDesktopLease;
      let entered!: () => void;
      let rejectLock!: (error: Error) => void;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      h.deps.lockScreen = vi.fn(async () => {
        entered();
        return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
      });
      const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
      await enteredPromise;
      h.deps.changed = vi.fn(() => { void h.controller.state; });
      if (operation === 'stopDisplay') h.controller.stopDisplay('1', 'display-changed');
      else h.controller.stopLeaseById(lease.lease, 'capture-exited');
      expect(h.controller.hasLease(lease.lease)).toBe(false);
      expect(() => h.controller.input(lease.lease, 1, [{ kind: 'key', key: 'KeyA', down: true }])).toThrow();
      expect(h.deps.input).not.toHaveBeenCalled();
      rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
      await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
      expect(h.controller.activeLeases).toEqual([]);
    },
  );

  it('restores host mute and non-protected privacy screen when the last controlling lease stops while a view-only lease survives', async () => {
    const h = multiHarness(twoDisplays);
    const stopHostMute = vi.fn(async () => {});
    const stopPrivacyScreen = vi.fn();
    const stopWindowActions = vi.fn(async () => {});
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = stopHostMute;
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = stopPrivacyScreen;
    h.deps.stopWindowActions = stopWindowActions;

    const controllingLease = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    })) as RemoteDesktopLease;
    const viewOnlyLease = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
      control: false,
    })) as RemoteDesktopLease;

    await h.controller.request('viewer', {
      op: 'hostMute',
      lease: controllingLease.lease,
      enabled: true,
    });
    await h.controller.request('viewer', {
      op: 'privacyScreen',
      lease: controllingLease.lease,
      enabled: true,
    });

    await h.controller.request('viewer', { op: 'stop', lease: controllingLease.lease });

    expect(h.controller.hasLease(controllingLease.lease)).toBe(false);
    expect(h.controller.hasLease(viewOnlyLease.lease)).toBe(true);
    expect(stopHostMute).toHaveBeenCalledTimes(1);
    expect(stopPrivacyScreen).toHaveBeenCalledTimes(1);
    expect(stopWindowActions).toHaveBeenCalledTimes(1);
  });

  it('restores safety after a controlling lease is deferred during remote forceStop lock', async () => {
    const h = multiHarness(twoDisplays);
    const stopHostMute = vi.fn(async () => {});
    const stopPrivacyScreen = vi.fn();
    const stopWindowActions = vi.fn(async () => {});
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = stopHostMute;
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = stopPrivacyScreen;
    h.deps.stopWindowActions = stopWindowActions;
    const controllingLease = (await h.controller.request('viewer', {
      op: 'start', displayId: '1', multiDisplay: true, control: true,
    })) as RemoteDesktopLease;
    const viewOnlyLease = (await h.controller.request('viewer', {
      op: 'start', displayId: '2', multiDisplay: true, control: false,
    })) as RemoteDesktopLease;
    await h.controller.request('viewer', { op: 'hostMute', lease: controllingLease.lease, enabled: true });
    await h.controller.request('viewer', { op: 'privacyScreen', lease: controllingLease.lease, enabled: true });
    let entered!: () => void;
    let rejectLock!: (error: Error) => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    h.controller.stopDisplay('1', 'display-changed');
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.controller.hasLease(controllingLease.lease)).toBe(false);
    expect(h.controller.hasLease(viewOnlyLease.lease)).toBe(true);
    expect(stopHostMute).toHaveBeenCalledTimes(1);
    expect(stopPrivacyScreen).toHaveBeenCalledTimes(1);
    expect(stopWindowActions).toHaveBeenCalledTimes(1);
  });

  it('restores deferred safety once when multiple controlling leases stop together', async () => {
    const h = multiHarness(twoDisplays);
    const stopHostMute = vi.fn(async () => {});
    const stopPrivacyScreen = vi.fn();
    const stopWindowActions = vi.fn(async () => {});
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = stopHostMute;
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = stopPrivacyScreen;
    h.deps.stopWindowActions = stopWindowActions;
    const leases = (await Promise.all([
      h.controller.request('viewer', { op: 'start', displayId: '1', multiDisplay: true, control: true }),
      h.controller.request('viewer', { op: 'start', displayId: '2', multiDisplay: true, control: true }),
    ])) as [RemoteDesktopLease, RemoteDesktopLease];
    await h.controller.request('viewer', { op: 'hostMute', lease: leases[0].lease, enabled: true });
    await h.controller.request('viewer', { op: 'privacyScreen', lease: leases[0].lease, enabled: true });
    let entered!: () => void;
    let rejectLock!: (error: Error) => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    h.controller.stopLeaseById(leases[0].lease, 'display-changed');
    h.controller.stopLeaseById(leases[1].lease, 'display-changed');
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(stopHostMute).toHaveBeenCalledTimes(1);
    expect(stopPrivacyScreen).toHaveBeenCalledTimes(1);
    expect(stopWindowActions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['stopDisplay', ['1', '2']],
    ['stopDisplay', ['2', '1']],
    ['stopLeaseById', ['1', '2']],
    ['stopLeaseById', ['2', '1']],
  ] as const)(
    'restores safety after three-display deferred %s in order %s',
    async (operation, order) => {
      const displays = [
        ...twoDisplays,
        { id: '3', name: 'Third', width: 1920, height: 1080 },
      ];
      const h = multiHarness(displays);
      const stopHostMute = vi.fn(async () => {});
      const stopPrivacyScreen = vi.fn();
      const stopWindowActions = vi.fn(async () => {});
      h.deps.hostMute = vi.fn(async () => {});
      h.deps.stopHostMute = stopHostMute;
      h.deps.privacyScreen = vi.fn(async () => {});
      h.deps.stopPrivacyScreen = stopPrivacyScreen;
      h.deps.stopWindowActions = stopWindowActions;
      const leases = (await Promise.all(displays.map((display, index) =>
        h.controller.request('viewer', {
          op: 'start', displayId: display.id, multiDisplay: true, control: index === 0,
        }),
      ))) as [RemoteDesktopLease, RemoteDesktopLease, RemoteDesktopLease];
      await h.controller.request('viewer', { op: 'hostMute', lease: leases[0].lease, enabled: true });
      await h.controller.request('viewer', { op: 'privacyScreen', lease: leases[0].lease, enabled: true });
      let entered!: () => void;
      let rejectLock!: (error: Error) => void;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      h.deps.lockScreen = vi.fn(async () => {
        entered();
        return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
      });
      const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
      await enteredPromise;
      for (const displayId of order) {
        const lease = leases.find((item) => item.display.id === displayId)!;
        if (operation === 'stopDisplay') h.controller.stopDisplay(displayId, 'display-changed');
        else h.controller.stopLeaseById(lease.lease, 'display-changed');
      }
      rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
      await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.controller.hasLease(leases[0].lease)).toBe(false);
      expect(h.controller.hasLease(leases[1].lease)).toBe(false);
      expect(h.controller.hasLease(leases[2].lease)).toBe(true);
      expect(stopHostMute).toHaveBeenCalledTimes(1);
      expect(stopPrivacyScreen).toHaveBeenCalledTimes(1);
      expect(stopWindowActions).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves protected privacy and clears deferred safety state when a third lease survives', async () => {
    const displays = [
      ...twoDisplays,
      { id: '3', name: 'Third', width: 1920, height: 1080 },
    ];
    const h = multiHarness(displays);
    const baseCaps = h.deps.capabilities;
    h.deps.capabilities = vi.fn(async () => ({
      ...(await baseCaps()),
      privacyScreen: true,
      privacyScreenOnStart: true,
    }));
    let privacyEnabled = false;
    const stopHostMute = vi.fn(async () => {});
    const stopPrivacyScreen = vi.fn(() => { privacyEnabled = false; });
    const stopWindowActions = vi.fn(async () => {});
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = stopHostMute;
    h.deps.privacyScreen = vi.fn(async (enabled: boolean) => { privacyEnabled = enabled; });
    h.deps.stopPrivacyScreen = stopPrivacyScreen;
    h.deps.stopWindowActions = stopWindowActions;
    const leases = (await Promise.all([
      h.controller.request('viewer', {
        op: 'start', displayId: '1', multiDisplay: true, control: true, privacyScreenOnStart: true,
      }),
      h.controller.request('viewer', {
        op: 'start', displayId: '2', multiDisplay: true, control: true, privacyScreenOnStart: true,
      }),
      h.controller.request('viewer', {
        op: 'start', displayId: '3', multiDisplay: true, control: true, privacyScreenOnStart: true,
      }),
    ])) as [RemoteDesktopLease, RemoteDesktopLease, RemoteDesktopLease];
    await h.controller.request('viewer', { op: 'control', lease: leases[1].lease, enabled: false });
    await h.controller.request('viewer', { op: 'control', lease: leases[2].lease, enabled: false });
    await h.controller.request('viewer', { op: 'hostMute', lease: leases[0].lease, enabled: true });
    await h.controller.request('viewer', { op: 'privacyScreen', lease: leases[0].lease, enabled: true });
    expect(privacyEnabled).toBe(true);
    let entered!: () => void;
    let rejectLock!: (error: Error) => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    h.controller.stopDisplay('1', 'display-changed');
    h.controller.stopDisplay('2', 'display-changed');
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.controller.hasLease(leases[2].lease)).toBe(true);
    expect(privacyEnabled).toBe(true);
    expect(stopHostMute).toHaveBeenCalledTimes(1);
    expect(stopPrivacyScreen).not.toHaveBeenCalled();
    expect(stopWindowActions).toHaveBeenCalledTimes(1);
  });

  it('clears deferred safety state while another controlling lease survives', async () => {
    const displays = [
      ...twoDisplays,
      { id: '3', name: 'Third', width: 1920, height: 1080 },
    ];
    const h = multiHarness(displays);
    const stopHostMute = vi.fn(async () => {});
    const stopPrivacyScreen = vi.fn();
    const stopWindowActions = vi.fn(async () => {});
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = stopHostMute;
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = stopPrivacyScreen;
    h.deps.stopWindowActions = stopWindowActions;
    const leases = (await Promise.all(displays.map((display, index) =>
      h.controller.request('viewer', {
        op: 'start', displayId: display.id, multiDisplay: true, control: index !== 1,
      }),
    ))) as [RemoteDesktopLease, RemoteDesktopLease, RemoteDesktopLease];
    await h.controller.request('viewer', { op: 'hostMute', lease: leases[0].lease, enabled: true });
    await h.controller.request('viewer', { op: 'privacyScreen', lease: leases[0].lease, enabled: true });
    let entered!: () => void;
    let rejectLock!: (error: Error) => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    h.controller.stopDisplay('1', 'display-changed');
    h.controller.stopDisplay('2', 'display-changed');
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.controller.hasLease(leases[2].lease)).toBe(true);
    expect((h.controller as unknown as { deferredSafetyNeedsRestore: boolean }).deferredSafetyNeedsRestore)
      .toBe(false);
    expect(stopHostMute).not.toHaveBeenCalled();
    expect(stopPrivacyScreen).not.toHaveBeenCalled();
    expect(stopWindowActions).not.toHaveBeenCalled();
    await h.controller.request('viewer', { op: 'stop', lease: leases[2].lease });
    expect(stopHostMute).toHaveBeenCalledTimes(1);
    expect(stopPrivacyScreen).toHaveBeenCalledTimes(1);
    expect(stopWindowActions).toHaveBeenCalledTimes(1);
  });

  it.each(['stopByUser', 'stopDisplay'] as const)(
    'does not leave an unhandled rejection after remote and %s locks both fail',
    async (operation) => {
      const h = multiHarness([twoDisplays[0]]);
      await h.controller.request('viewer', {
        op: 'start', displayId: '1', multiDisplay: true, control: true, lockOnExit: true,
      });
      let entered!: () => void;
      let rejectRemote!: (error: Error) => void;
      let lockCalls = 0;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      h.deps.lockScreen = vi.fn(() => {
        lockCalls += 1;
        if (lockCalls === 1) {
          entered();
          return new Promise<void>((_resolve, reject) => { rejectRemote = reject; });
        }
        return Promise.reject(new Error('DESKTOP_LOCK_UNAVAILABLE'));
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
        await enteredPromise;
        if (operation === 'stopByUser') h.controller.stopByUser();
        else h.controller.stopDisplay('1', 'display-changed');
        rejectRemote(new Error('DESKTOP_LOCK_UNAVAILABLE'));
        await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(h.controller.state).toBeNull();
        expect(lockCalls).toBe(2);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );

  it('preserves the deferred stop error for an explicitly awaited single-lease stop', async () => {
    const h = multiHarness([twoDisplays[0]]);
    const lease = (await h.controller.request('viewer', {
      op: 'start', displayId: '1', multiDisplay: true, control: true, lockOnExit: true,
    })) as RemoteDesktopLease;
    let entered!: () => void;
    let rejectRemote!: (error: Error) => void;
    let lockCalls = 0;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(() => {
      lockCalls += 1;
      if (lockCalls === 1) {
        entered();
        return new Promise<void>((_resolve, reject) => { rejectRemote = reject; });
      }
      return Promise.reject(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    });
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    const deferredStop = h.controller.request('viewer', {
      op: 'stop', lease: lease.lease, lockScreen: true,
    });
    rejectRemote(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    await expect(deferredStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.controller.state).toBeNull();
    expect(lockCalls).toBe(2);
  });

  it('preserves protected-start privacy when another protected lease survives without control', async () => {
    const h = multiHarness(twoDisplays);
    let privacyEnabled = false;
    const stopHostMute = vi.fn(async () => {});
    const stopPrivacyScreen = vi.fn(() => {
      privacyEnabled = false;
    });
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = stopHostMute;
    h.deps.privacyScreen = vi.fn(async (enabled: boolean) => {
      privacyEnabled = enabled;
    });
    h.deps.stopPrivacyScreen = stopPrivacyScreen;
    const baseCaps = h.deps.capabilities;
    h.deps.capabilities = vi.fn(async () => ({
      ...(await baseCaps()),
      privacyScreen: true,
      privacyScreenOnStart: true,
    }));

    const first = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
      privacyScreenOnStart: true,
    })) as RemoteDesktopLease;
    const second = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
      control: true,
      privacyScreenOnStart: true,
    })) as RemoteDesktopLease;

    await h.controller.request('viewer', { op: 'control', lease: second.lease, enabled: false });
    await h.controller.request('viewer', { op: 'hostMute', lease: first.lease, enabled: true });
    expect(privacyEnabled).toBe(true);

    await h.controller.request('viewer', { op: 'stop', lease: first.lease });

    expect(h.controller.hasLease(second.lease)).toBe(true);
    expect(stopHostMute).toHaveBeenCalledTimes(1);
    expect(stopPrivacyScreen).not.toHaveBeenCalled();
    expect(privacyEnabled).toBe(true);
  });

  it('invalidates queued multi-display starts when the host stops the session', async () => {
    const h = multiHarness(twoDisplays);
    let releaseFirstCap!: () => void;
    let holdFirstCap = true;
    const baseCaps = h.deps.capabilities;
    h.deps.capabilities = vi.fn(async () => {
      if (holdFirstCap) {
        holdFirstCap = false;
        await new Promise<void>((resolve) => {
          releaseFirstCap = resolve;
        });
      }
      return baseCaps();
    });

    const first = h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    });
    await Promise.resolve();
    const queued = h.controller.request('viewer', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
      control: true,
    });

    await h.controller.stop(undefined, false, 'user-stop');
    releaseFirstCap();

    await expect(first).rejects.toThrow('DESKTOP_DISABLED');
    await expect(queued).rejects.toThrow('DESKTOP_DISABLED');
    expect(h.controller.state).toBeNull();
  });

  it('rejects resume after a non-covered user stop following a covered exit and bounds coveredExits', async () => {
    const h = multiHarness(twoDisplays);
    let coverUp = true;
    h.deps.lockScreen = vi.fn(async () => {});
    h.deps.coverLockFailure = vi.fn(async () => {});
    h.deps.protectOnExit = vi.fn(async () => 'covered' as const);
    h.deps.exitCoverUp = () => coverUp;
    h.deps.hostIdle = () => ({ awayAfterMs: 60_000, keepWhileWorking: false });

    const round1 = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      lockOnExit: true,
    })) as RemoteDesktopLease;
    await h.controller.request('viewer', { op: 'control', lease: round1.lease, enabled: true });
    await h.controller.stop('viewer', true, 'heartbeat-expired');

    const round2 = (await h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      resume: true,
      lockOnExit: true,
    })) as RemoteDesktopLease;
    expect(round2.lease).not.toBe(round1.lease);

    h.controller.stopByUser();
    expect(coverUp).toBe(true);
    await expect(
      h.controller.request('viewer', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');

    const internal = h.controller as unknown as {
      userStopped: Map<string, Set<string>>;
      coveredExits: Map<string, Set<string>>;
      markUserStopped(peer: string, lease: string): void;
      markCoveredExit(peer: string, lease: string): void;
    };
    for (let i = 0; i < 80; i += 1) {
      const id = `covered-lease-${i}`;
      internal.markUserStopped('viewer', id);
      internal.markCoveredExit('viewer', id);
    }
    expect(internal.userStopped.get('viewer')?.size).toBe(32);
    expect(internal.coveredExits.get('viewer')?.size).toBe(32);

    internal.markUserStopped('viewer', 'uncovered-latest');
    await expect(
      h.controller.request('viewer', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');
    coverUp = false;
  });

  it('rejects non-queued or cross-peer starts in the microtask gap between queued multi-display starts', async () => {
    const h = multiHarness(twoDisplays);
    let releaseFirstCap!: () => void;
    let holdFirstCap = true;
    const baseCaps = h.deps.capabilities;
    h.deps.capabilities = vi.fn(async () => {
      if (holdFirstCap) {
        holdFirstCap = false;
        await new Promise<void>((resolve) => {
          releaseFirstCap = resolve;
        });
      }
      return baseCaps();
    });

    const first = h.controller.request('viewer', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    }) as Promise<RemoteDesktopLease>;
    await Promise.resolve();
    const queued = h.controller.request('viewer', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
      control: true,
    }) as Promise<RemoteDesktopLease>;

    let gapNonQueued!: Promise<unknown>;
    let gapCrossPeer!: Promise<unknown>;
    const observedGap = first.then(() => {
      gapNonQueued = h.controller.request('viewer', {
        op: 'start',
        displayId: '1',
      });
      gapCrossPeer = h.controller.request('other-viewer', {
        op: 'start',
        displayId: '1',
        multiDisplay: true,
      });
    });

    releaseFirstCap();
    const lease1 = await first;
    await observedGap;
    await expect(gapNonQueued).rejects.toThrow('DESKTOP_BUSY');
    await expect(gapCrossPeer).rejects.toThrow('DESKTOP_BUSY');
    const lease2 = await queued;
    expect(h.controller.hasLease(lease1.lease)).toBe(true);
    expect(h.controller.hasLease(lease2.lease)).toBe(true);
  });

  it('lists active sessions without leaking leases, force-stops another peer without allowing silent resume, and supports standalone lockScreen', async () => {
    const lockScreen = vi.fn(async () => {});
    const h = harness();
    h.deps.multiDisplay = true;
    h.deps.lockScreen = lockScreen;
    h.deps.capabilities = vi.fn(async () => ({
      version: 1 as const,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: [
        { id: '1', name: 'Main', width: 1440, height: 900 },
        { id: '2', name: 'Side', width: 1920, height: 1080 },
      ],
    }));

    const caps = (await h.controller.request('admin-peer', { op: 'capabilities' })) as {
      sessionControl?: boolean;
      standaloneLock?: boolean;
    };
    expect(caps.sessionControl).toBe(true);
    expect(caps.standaloneLock).toBe(true);

    const lease1 = (await h.controller.request('viewer-a', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    })) as RemoteDesktopLease;
    await h.controller.request('viewer-a', {
      op: 'start',
      displayId: '2',
      multiDisplay: true,
    });

    const listed = await h.controller.request('admin-peer', { op: 'sessions' });
    expect(listed).toEqual({
      sessions: [
        {
          peerDeviceId: 'viewer-a',
          displayIds: ['1', '2'],
          controlling: true,
          kind: 'desktop',
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(lease1.lease);

    expect(
      await h.controller.request('admin-peer', {
        op: 'forceStop',
        peerDeviceId: 'other-peer',
      }),
    ).toEqual({ stopped: 0 });
    expect(h.controller.hasLease(lease1.lease)).toBe(true);

    expect(
      await h.controller.request('admin-peer', {
        op: 'forceStop',
        peerDeviceId: 'viewer-a',
        lockScreen: true,
      }),
    ).toEqual({ stopped: 2, locked: true });
    expect(lockScreen).toHaveBeenCalledTimes(1);
    expect(h.controller.hasLease(lease1.lease)).toBe(false);
    expect(await h.controller.request('admin-peer', { op: 'sessions' })).toEqual({ sessions: [] });

    await expect(
      h.controller.request('viewer-a', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');

    expect(await h.controller.request('admin-peer', { op: 'lockScreen' })).toEqual({ locked: true });
    expect(lockScreen).toHaveBeenCalledTimes(2);
  });

  it('enforces authenticationSession on sessions, forceStop, and lockScreen', async () => {
    const h = harness();
    const lockScreen = vi.fn(async () => {});
    h.deps.lockScreen = lockScreen;
    h.deps.authenticationSession = (peer) => (peer === 'authed-peer' ? 'sess-1' : null);

    const lease = (await h.controller.request('authed-peer', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as RemoteDesktopLease;

    await expect(h.controller.request('unauthed-peer', { op: 'sessions' })).rejects.toThrow(
      'DESKTOP_AUTHENTICATION_REQUIRED',
    );
    await expect(
      h.controller.request('unauthed-peer', { op: 'forceStop', lockScreen: true }),
    ).rejects.toThrow('DESKTOP_AUTHENTICATION_REQUIRED');
    await expect(h.controller.request('unauthed-peer', { op: 'lockScreen' })).rejects.toThrow(
      'DESKTOP_AUTHENTICATION_REQUIRED',
    );
    expect(h.controller.hasLease(lease.lease)).toBe(true);
    expect(lockScreen).not.toHaveBeenCalled();

    expect(await h.controller.request('authed-peer', { op: 'sessions' })).toEqual({
      sessions: [{ peerDeviceId: 'authed-peer', displayIds: ['1'], controlling: true, kind: 'desktop' }],
    });
  });

  it('locks and blocks cover resume when forceStop races an in-flight cover exit, and validates caller auth rather than kicked peer', async () => {
    const h = harness();
    let releaseCover!: (outcome: 'covered' | void) => void;
    let revokeViewerDuringLock = false;
    let viewerAuthorized = true;
    h.deps.authorized = (peer) => (peer === 'viewer-a' ? viewerAuthorized : true);
    const lockScreen = vi.fn(async (current?: () => boolean) => {
      if (revokeViewerDuringLock) viewerAuthorized = false;
      expect(current?.()).toBe(true);
    });
    h.deps.protectOnExit = vi.fn(
      () =>
        new Promise<'covered' | void>((resolve) => {
          releaseCover = resolve;
        }),
    );
    h.deps.lockScreen = lockScreen;

    await h.controller.request('viewer-a', { op: 'start', displayId: '1', control: true });
    const coverStop = h.controller.stop('viewer-a', true, 'peer-offline');
    await Promise.resolve();

    const forcePromise = h.controller.request('admin-peer', {
      op: 'forceStop',
      peerDeviceId: 'viewer-a',
      lockScreen: true,
    });
    releaseCover('covered');
    await coverStop;
    expect(await forcePromise).toEqual({ stopped: 1, locked: true });
    expect(lockScreen).toHaveBeenCalledTimes(1);
    await expect(
      h.controller.request('viewer-a', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');

    viewerAuthorized = true;
    await h.controller.request('viewer-a', { op: 'start', displayId: '1', control: true });
    revokeViewerDuringLock = true;
    expect(
      await h.controller.request('admin-peer', {
        op: 'forceStop',
        peerDeviceId: 'viewer-a',
        lockScreen: true,
      }),
    ).toEqual({ stopped: 1, locked: true });
    expect(lockScreen).toHaveBeenCalledTimes(2);
  });

  it('keeps the active privacy screen until forceStop has completed the OS lock', async () => {
    const h = harness();
    const stopPrivacyScreen = vi.fn();
    const lockScreen = vi.fn(async () => {
      expect(stopPrivacyScreen).not.toHaveBeenCalled();
    });
    h.deps.lockScreen = lockScreen;
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = stopPrivacyScreen;

    const { lease } = await h.start();
    await h.controller.request('phone', { op: 'control', lease, enabled: true });
    await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });
    await expect(h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true }))
      .resolves.toEqual({ stopped: 1, locked: true });
    expect(lockScreen).toHaveBeenCalledOnce();
    expect(stopPrivacyScreen).toHaveBeenCalledOnce();
    expect(lockScreen.mock.invocationCallOrder[0]).toBeLessThan(
      stopPrivacyScreen.mock.invocationCallOrder[0],
    );
  });

  it('keeps control and media intact when remote forceStop cannot lock the screen', async () => {
    const h = harness();
    h.deps.lockScreen = vi.fn(async () => {
      throw new Error('DESKTOP_LOCK_UNAVAILABLE');
    });
    const baseCapabilities = h.deps.capabilities;
    h.deps.capabilities = async () => ({
      ...(await baseCapabilities()),
      platform: 'win32',
      privacyScreen: true,
      privacyScreenOnStart: true,
    });
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = vi.fn();
    const lease = await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
      privacyScreenOnStart: true,
    }) as RemoteDesktopLease;
    vi.mocked(h.deps.stopInput).mockClear();
    vi.mocked(h.deps.stopVideo).mockClear();

    await expect(h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true }))
      .rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.controller.hasLease(lease.lease)).toBe(true);
    expect(h.controller.state).toMatchObject({ peer: 'phone', controlling: true });
    expect(h.controller.activeLeases[0]).toMatchObject({ privacyActive: true });
    expect(h.deps.stopInput).not.toHaveBeenCalled();
    expect(h.deps.stopVideo).not.toHaveBeenCalled();
    expect(h.deps.stopPrivacyScreen).not.toHaveBeenCalled();
  });

  it('keeps a protected privacy lease usable while remote forceStop lock is pending', async () => {
    const h = harness();
    let rejectLock!: (error: Error) => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const baseCapabilities = h.deps.capabilities;
    h.deps.capabilities = async () => ({
      ...(await baseCapabilities()),
      platform: 'win32' as const,
      privacyScreen: true,
      privacyScreenOnStart: true,
    });
    h.deps.privacyScreen = vi.fn(async () => {});
    h.deps.stopPrivacyScreen = vi.fn();
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const lease = await h.controller.request('phone', {
      op: 'start', displayId: '1', control: true, privacyScreenOnStart: true,
    }) as RemoteDesktopLease;

    expect(h.controller.privacyActive).toBe(true);
    expect(h.controller.hasLease(lease.lease)).toBe(true);
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: lease.lease }))
      .resolves.toMatchObject({ controlling: true });

    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    expect(h.controller.hasLease(lease.lease)).toBe(true);
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: lease.lease }))
      .resolves.toMatchObject({ controlling: true });
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.controller.hasLease(lease.lease)).toBe(true);
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: lease.lease }))
      .resolves.toMatchObject({ controlling: true });
    expect(h.controller.privacyActive).toBe(true);
    expect(h.deps.stopPrivacyScreen).not.toHaveBeenCalled();
  });

  it.each([
    ['signaling-lost', 'stop-first'],
    ['signaling-lost', 'drop-first'],
    ['peer-offline', 'stop-first'],
    ['peer-offline', 'drop-first'],
    ['privacy-failed', 'stop-first'],
    ['privacy-failed', 'drop-first'],
  ] as const)(
    'keeps an explicit user stop stronger than %s when %s',
    async (reason, order) => {
      const h = harness();
      h.deps.protectOnExit = vi.fn(async () => 'covered' as const);
      h.deps.exitCoverUp = () => true;
      let entered!: () => void;
      let rejectLock!: (error: Error) => void;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      h.deps.lockScreen = vi.fn(async () => {
        entered();
        return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
      });
      const lease = await h.controller.request('phone', {
        op: 'start', displayId: '1', control: true, lockOnExit: true,
      }) as RemoteDesktopLease;
      const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
      await enteredPromise;
      const drop = () => {
        if (reason === 'peer-offline') h.controller.signalingLost('phone');
        else if (reason === 'privacy-failed') return h.controller.privacyFailed(true);
        else h.controller.signalingLost();
      };
      let dropResult: Promise<void> | undefined;
      if (order === 'stop-first') {
        h.controller.stopByUser();
        dropResult = drop();
      } else {
        dropResult = drop();
        h.controller.stopByUser();
      }
      expect((h.controller as unknown as { deferredStopReason: string | null }).deferredStopReason)
        .toBe('user-stop');
      rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
      await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (dropResult) await dropResult;
      await expect(
        h.controller.request('phone', { op: 'start', displayId: '1', resume: true, control: true }),
      ).rejects.toThrow('DESKTOP_STOPPED');
      expect(h.controller.hasLease(lease.lease)).toBe(false);
    },
  );

  it('allows a covered resume after a pure signaling loss', async () => {
    const h = harness();
    h.deps.protectOnExit = vi.fn(async () => 'covered' as const);
    h.deps.exitCoverUp = () => true;
    let entered!: () => void;
    let rejectLock!: (error: Error) => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    await h.controller.request('phone', {
      op: 'start', displayId: '1', control: true, lockOnExit: true,
    });
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    h.controller.signalingLost();
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true, control: true }),
    ).resolves.toMatchObject({ controlling: true });
  });

  it.each(['stopByUser', 'signalingLost', 'stopDisplay'] as const)(
    'does not apply a completed deferred stop to a replacement lease after %s',
    async (operation) => {
      const h = harness();
      let releaseMute!: () => void;
      h.deps.hostMute = vi.fn(async () => {});
      h.deps.stopHostMute = vi.fn(() => new Promise<void>((resolve) => { releaseMute = resolve; }));
      const oldLease = await h.controller.request('phone', {
        op: 'start', displayId: '1', control: true, lockOnExit: true,
      }) as RemoteDesktopLease;
      await h.controller.request('phone', { op: 'hostMute', lease: oldLease.lease, enabled: true });
      let entered!: () => void;
      let releaseLock!: () => void;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      h.deps.lockScreen = vi.fn(async () => {
        entered();
        return new Promise<void>((resolve) => { releaseLock = resolve; });
      });
      const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
      await enteredPromise;
      if (operation === 'stopByUser') h.controller.stopByUser();
      else if (operation === 'signalingLost') h.controller.signalingLost();
      else h.controller.stopDisplay('1', 'display-changed');
      releaseLock();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.controller.activeLeases).toEqual([]);
      (h.controller as unknown as { safetyRestoring: Promise<void> | null }).safetyRestoring = null;
      const replacementPromise = h.controller.request('new-peer', {
        op: 'start', displayId: '1', control: true,
      }) as Promise<RemoteDesktopLease>;
      const replacement = await replacementPromise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseMute();
      await expect(forceStop).resolves.toMatchObject({ stopped: 1, locked: true });
      await expect(h.controller.request('new-peer', { op: 'heartbeat', lease: replacement.lease }))
        .resolves.toMatchObject({ controlling: true });
      expect(h.controller.hasLease(replacement.lease)).toBe(true);
      expect(h.deps.lockScreen).toHaveBeenCalledOnce();
    },
  );

  it('preserves the session when concurrent forceStop lock attempts fail', async () => {
    const h = harness();
    let rejectFirst!: (error: Error) => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const firstLock = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    const lockScreen = vi.fn(async () => {
      entered();
      return firstLock;
    });
    h.deps.lockScreen = lockScreen;
    const lease = await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
    }) as RemoteDesktopLease;
    vi.mocked(h.deps.stopInput).mockClear();
    vi.mocked(h.deps.stopVideo).mockClear();

    const first = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: lease.lease })).resolves.toMatchObject({
      controlling: true,
    });
    const second = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    h.controller.stopByUser();
    rejectFirst(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(first).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    await expect(second).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(lockScreen).toHaveBeenCalledOnce();
    expect(h.controller.hasLease(lease.lease)).toBe(false);
    expect(h.deps.stopInput).toHaveBeenCalled();
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');
  });

  it('reuses a successful forceStop lock result for a waiter after a replacement lease starts', async () => {
    const h = harness();
    let releaseMute!: () => void;
    h.deps.hostMute = vi.fn(async () => {});
    h.deps.stopHostMute = vi.fn(() => new Promise<void>((resolve) => { releaseMute = resolve; }));
    const oldLease = await h.controller.request('phone', {
      op: 'start', displayId: '1', control: true, lockOnExit: true,
    }) as RemoteDesktopLease;
    await h.controller.request('phone', { op: 'hostMute', lease: oldLease.lease, enabled: true });

    let entered!: () => void;
    let releaseLock!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    const first = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    const second = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    releaseLock();
    await vi.waitFor(() => expect(h.controller.activeLeases).toEqual([]));
    (h.controller as unknown as { safetyRestoring: Promise<void> | null }).safetyRestoring = null;
    const replacement = await h.controller.request('new-peer', {
      op: 'start', displayId: '1', control: true,
    }) as RemoteDesktopLease;
    releaseMute();

    await expect(first).resolves.toMatchObject({ stopped: 1, locked: true });
    await expect(second).resolves.toMatchObject({ stopped: 1, locked: true });
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
    await expect(h.controller.request('new-peer', { op: 'heartbeat', lease: replacement.lease }))
      .resolves.toMatchObject({ controlling: true });
  });

  it('propagates a failed ordinary lock to every concurrent stop request', async () => {
    const h = harness();
    let entered!: () => void;
    let rejectLock!: (error: Error) => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const { lease } = await h.start();
    const first = h.controller.request('phone', { op: 'stop', lease, lockScreen: true });
    await enteredPromise;
    const second = h.controller.request('phone', { op: 'stop', lease, lockScreen: true });
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(first).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    await expect(second).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.deps.lockScreen).toHaveBeenCalledOnce();
  });

  it('honors a local stop requested while remote forceStop lock is pending', async () => {
    const h = harness();
    let rejectLock!: (error: Error) => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const { lease } = await h.start();
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    h.controller.stopByUser();
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.controller.hasLease(lease)).toBe(false);
    expect(h.deps.stopInput).toHaveBeenCalled();
    await expect(
      h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
    ).rejects.toThrow('DESKTOP_STOPPED');
  });

  it.each(['authorization-lost', 'authentication-changed'] as const)(
    'blocks %s access while remote forceStop lock is pending',
    async (reason) => {
    const h = harness();
    let authentication = 'original';
    let rejectLock!: (error: Error) => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    h.deps.authenticationSession = () => authentication;
    h.deps.lockScreen = vi.fn(async () => {
      entered();
      return new Promise<void>((_resolve, reject) => { rejectLock = reject; });
    });
    const lease = await h.controller.request('phone', {
      op: 'start', displayId: '1', control: true,
    }) as RemoteDesktopLease;
    const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
    await enteredPromise;
    const changed = vi.fn(() => { void h.controller.state; });
    h.deps.changed = changed;
    if (reason === 'authorization-lost') h.revoke();
    else authentication = 'replacement';
    h.controller.tick();
    expect(changed).toHaveBeenCalledOnce();
    expect(h.controller.hasLease(lease.lease)).toBe(false);
    expect(() => h.controller.input(lease.lease, 1, [{ kind: 'release' }])).toThrow();
    expect(h.deps.input).not.toHaveBeenCalled();
    await expect(h.controller.request('phone', { op: 'heartbeat', lease: lease.lease })).rejects.toThrow();
    rejectLock(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.controller.activeLeases).toEqual([]);
    },
  );

  it.each(['win32', 'darwin'] as const)(
    'keeps the local privacy exit protection when remote lock fails first on %s',
    async (platform) => {
      const h = harness();
      let rejectRemote!: (error: Error) => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
      const lockCalls: string[] = [];
      h.deps.capabilities = vi.fn(async () => ({
        version: 1 as const,
        enabled: true,
        canControl: true,
        platform,
        lockOnExit: true,
        privacyScreen: true,
        privacyScreenOnStart: true,
        displays: [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
      }));
      h.deps.privacyScreen = vi.fn(async () => {});
      h.deps.stopPrivacyScreen = vi.fn(() => lockCalls.push('stopPrivacyScreen'));
      h.deps.coverLockFailure = vi.fn(async () => { lockCalls.push('coverLockFailure'); });
      h.deps.lockScreen = vi.fn(async () => {
        if (lockCalls.length === 0) {
          lockCalls.push('remoteLock');
          entered();
          return new Promise<void>((_resolve, reject) => { rejectRemote = reject; });
        }
        lockCalls.push('localLock');
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      });
      const { lease } = await h.controller.request('phone', {
        op: 'start', displayId: '1', control: true, lockOnExit: true,
        ...(platform === 'win32' ? { privacyScreenOnStart: true } : {}),
      }) as RemoteDesktopLease;
      await h.controller.request('phone', { op: 'privacyScreen', lease, enabled: true });

      const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
      await enteredPromise;
      const normalStop = h.controller.request('phone', { op: 'stop', lease });
      const localExit = h.controller.stopPrivacyByUser();
      rejectRemote(new Error('DESKTOP_LOCK_UNAVAILABLE'));
      await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
      await expect(normalStop).resolves.toEqual({ ok: true });
      await localExit;
      expect(lockCalls.indexOf('coverLockFailure')).toBeGreaterThanOrEqual(0);
      expect(lockCalls.indexOf('coverLockFailure')).toBeLessThan(lockCalls.indexOf('stopPrivacyScreen'));
      expect(h.controller.activeLeases).toEqual([]);
      await expect(
        h.controller.request('phone', { op: 'start', displayId: '1', resume: true }),
      ).rejects.toThrow('DESKTOP_STOPPED');
    },
  );

  it.each([
    'stopByUser',
    'stopDisplay',
    'signalingLost',
    'privacy-exit',
  ] as const)(
    'merges explicit lock intent with %s after remote forceStop in both orders',
    async (operation) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        for (const order of ['explicit-first', 'global-first'] as const) {
          const h = multiHarness([twoDisplays[0]]);
        const lockCalls: string[] = [];
        let rejectRemote!: (error: Error) => void;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
        h.deps.lockScreen = vi.fn(async () => {
          lockCalls.push(lockCalls.length === 0 ? 'remoteLock' : 'localLock');
          if (lockCalls.length === 1) {
            entered();
            return new Promise<void>((_resolve, reject) => { rejectRemote = reject; });
          }
          throw new Error('DESKTOP_LOCK_UNAVAILABLE');
        });
        const lease = (await h.controller.request('phone', {
          op: 'start', displayId: '1', control: true, lockOnExit: false,
        })) as RemoteDesktopLease;
        if (operation === 'privacy-exit') {
          h.deps.privacyScreen = vi.fn(async () => {});
          h.deps.coverLockFailure = vi.fn(async () => {});
          await h.controller.request('phone', {
            op: 'privacyScreen', lease: lease.lease, enabled: true, lockOnExit: true,
          });
        }
        const forceStop = h.controller.request('admin-peer', { op: 'forceStop', lockScreen: true });
        await enteredPromise;
        const globalStop = () => {
          if (operation === 'stopByUser') return h.controller.stopByUser();
          if (operation === 'stopDisplay') return h.controller.stopDisplay('1', 'display-changed');
          if (operation === 'signalingLost') return h.controller.signalingLost();
          return h.controller.stopPrivacyByUser();
        };
        let explicitStop: Promise<unknown>;
        let globalResult: void | Promise<void>;
        if (order === 'explicit-first') {
          explicitStop = h.controller.request('phone', { op: 'stop', lease: lease.lease, lockScreen: true });
          globalResult = globalStop();
        } else {
          globalResult = globalStop();
          explicitStop = h.controller.request('phone', { op: 'stop', lease: lease.lease, lockScreen: true });
        }
        rejectRemote(new Error('DESKTOP_LOCK_UNAVAILABLE'));
        await expect(forceStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
        await expect(explicitStop).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
        if (globalResult) await globalResult.catch(() => {});
        expect(lockCalls).toEqual(['remoteLock', 'localLock']);
        expect(h.controller.activeLeases).toEqual([]);
        }
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      expect(unhandled).toEqual([]);
    },
  );

  it('blocks start during standalone lockScreen, aborts standalone lock on revocation, and cancels in-flight start on forceStop', async () => {
    const h = harness();
    let releaseLock!: () => void;
    let observedSignal: AbortSignal | undefined;
    h.deps.lockScreen = vi.fn(
      (_current, signal) =>
        new Promise<void>((resolve) => {
          observedSignal = signal;
          releaseLock = resolve;
        }),
    );
    let adminAuthorized = true;
    h.deps.authorized = (peer) => (peer === 'admin-peer' ? adminAuthorized : true);

    const lockPromise = h.controller.request('admin-peer', { op: 'lockScreen' });
    await Promise.resolve();
    await expect(
      h.controller.request('viewer-a', { op: 'start', displayId: '1' }),
    ).rejects.toThrow('DESKTOP_BUSY');

    adminAuthorized = false;
    h.controller.tick();
    expect(observedSignal?.aborted).toBe(true);
    releaseLock();
    await lockPromise;

    adminAuthorized = true;
    let releasePrepare!: () => void;
    h.deps.prepare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releasePrepare = resolve;
        }),
    );
    const starting = h.controller.request('viewer-a', { op: 'start', displayId: '1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      await h.controller.request('admin-peer', { op: 'forceStop', peerDeviceId: 'viewer-a' }),
    ).toEqual({ stopped: 0 });
    releasePrepare();
    await expect(starting).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  });

  it('unblocks switchDisplay, moveWindowHere, and switchInputSource after privacyScreen settles while keeping in-flight gating and settled idempotency', async () => {
    const h = multiHarness(twoDisplays);
    let releasePrivacy!: () => void;
    let gatePrivacy = true;
    const privacyScreen = vi.fn(async () => {
      if (gatePrivacy) {
        gatePrivacy = false;
        await new Promise<void>((resolve) => {
          releasePrivacy = resolve;
        });
      }
    });
    h.deps.privacyScreen = privacyScreen;
    h.deps.windowDisplay = {
      notify: vi.fn(),
      switchInput: vi.fn(async () => true),
      moveHere: vi.fn(async () => true),
    };
    h.deps.switchInput = vi.fn(async () => true);
    h.deps.switchInputSource = vi.fn(async () => true);

    const lease = (await h.controller.request('phone', {
      op: 'start',
      displayId: '1',
      multiDisplay: true,
      control: true,
    })) as RemoteDesktopLease;

    const disableInFlight = h.controller.request('phone', {
      op: 'privacyScreen',
      lease: lease.lease,
      enabled: false,
    });
    await expect(
      h.controller.request('phone', { op: 'switchDisplay', lease: lease.lease, displayId: '2' }),
    ).rejects.toThrow('DESKTOP_DISPLAY_BUSY');
    await expect(
      h.controller.request('phone', { op: 'moveWindowHere', lease: lease.lease }),
    ).rejects.toThrow('DESKTOP_DISPLAY_BUSY');
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease: lease.lease }),
    ).rejects.toThrow('DESKTOP_DISPLAY_BUSY');

    releasePrivacy();
    await expect(disableInFlight).resolves.toEqual({ enabled: false });

    await expect(
      h.controller.request('phone', { op: 'switchDisplay', lease: lease.lease, displayId: '2' }),
    ).resolves.toMatchObject({ lease: lease.lease, display: { id: '2' }, controlling: true });
    await expect(
      h.controller.request('phone', { op: 'moveWindowHere', lease: lease.lease }),
    ).resolves.toEqual({ moved: true });
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease: lease.lease }),
    ).resolves.toEqual({ switched: true });

    await expect(
      h.controller.request('phone', { op: 'privacyScreen', lease: lease.lease, enabled: true }),
    ).resolves.toEqual({ enabled: true });
    await expect(
      h.controller.request('phone', { op: 'privacyScreen', lease: lease.lease, enabled: true }),
    ).resolves.toEqual({ enabled: true });
    expect(privacyScreen).toHaveBeenCalledTimes(2);

    await expect(
      h.controller.request('phone', { op: 'switchDisplay', lease: lease.lease, displayId: '1' }),
    ).resolves.toMatchObject({ lease: lease.lease, display: { id: '1' }, controlling: true });
    await expect(
      h.controller.request('phone', { op: 'moveWindowHere', lease: lease.lease }),
    ).resolves.toEqual({ moved: true });
    await expect(
      h.controller.request('phone', { op: 'switchInputSource', lease: lease.lease }),
    ).resolves.toEqual({ switched: true });
  });
});
