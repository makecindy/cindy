import { describe, expect, it, vi } from 'vitest';
import { RemoteDesktopController, type DesktopControllerDeps } from '../controller';
import { RemoteDesktopViewerSession, type RemoteDesktopLease } from '@cindy/device-link';
import type { ViewerDisplayHandle } from '../viewerDisplay';

function fixture() {
  const handle: ViewerDisplayHandle = {
    displayId: '2',
    resize: vi.fn(async (width, height) => ({ id: '2', name: 'Viewer', width, height })),
    restore: vi.fn(async () => ({ id: '1', name: 'Main', width: 1920, height: 1080 })),
    dispose: vi.fn(),
  };
  const deps: DesktopControllerDeps = {
    authorized: () => true,
    capabilities: async () => ({
      version: 1,
      enabled: true,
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
    createViewerDisplay: vi.fn(async () => handle),
  };
  const host = new RemoteDesktopController(deps);
  const start = async (control = true) => {
    const lease = (await host.request('phone', {
      op: 'start',
      displayId: '1',
    })) as RemoteDesktopLease;
    if (control) await host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    return lease;
  };
  return { host, deps, handle, start };
}

describe('viewer-sized desktop ownership', () => {
  it.each(['viewerDisplay', 'restoreViewerDisplay'] as const)(
    'keeps control and safety intact for an unsupported %s request',
    async (op) => {
      const f = fixture();
      delete f.deps.createViewerDisplay;
      f.deps.stopPrivacyScreen = vi.fn();
      f.deps.stopHostMute = vi.fn(async () => {});
      const { lease } = await f.start();
      await expect(
        f.host.request('phone', { op, lease, width: 1280, height: 720 }),
      ).rejects.toThrow('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
      expect(f.host.hasLease(lease)).toBe(true);
      expect(f.host.state?.controlling).toBe(true);
      expect(f.deps.stopInput).not.toHaveBeenCalled();
      expect(f.deps.stopVideo).not.toHaveBeenCalled();
      expect(f.deps.stopPrivacyScreen).not.toHaveBeenCalled();
      expect(f.deps.stopHostMute).not.toHaveBeenCalled();
      await f.host.stop();
    },
  );

  it.each(['viewerDisplay', 'restoreViewerDisplay'] as const)(
    'revokes old safety effects and pending privacy initialization during %s',
    async (op) => {
      const f = fixture();
      const { lease } = await f.start();
      if (op === 'restoreViewerDisplay') {
        await f.host.request('phone', { op: 'viewerDisplay', lease, width: 900, height: 1600 });
        await f.host.request('phone', { op: 'control', lease, enabled: true });
      }
      let ready!: () => void;
      f.deps.privacyScreen = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            ready = resolve;
          }),
      );
      f.deps.stopPrivacyScreen = vi.fn();
      f.deps.hostMute = vi.fn(async () => {});
      f.deps.stopHostMute = vi.fn(async () => {});
      f.deps.clipboardVersion = vi.fn(async () => 'old');
      await f.host.request('phone', { op: 'hostMute', lease, enabled: true });
      await f.host.request('phone', { op: 'clipboardSync', lease, enabled: true });
      const privacy = f.host.request('phone', { op: 'privacyScreen', lease, enabled: true });
      const rejected = expect(privacy).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      await f.host.request('phone', { op, lease, width: 900, height: 1600 });
      expect(f.deps.stopPrivacyScreen).toHaveBeenCalledOnce();
      expect(f.deps.stopHostMute).toHaveBeenCalledOnce();
      ready();
      await rejected;
      await f.host.request('phone', { op: 'control', lease, enabled: true });
      await expect(f.host.request('phone', { op: 'clipboardVersion', lease })).rejects.toThrow(
        'DESKTOP_CLIPBOARD_UNAVAILABLE',
      );
    },
  );
  it('does not release input or create a display after disconnect during safety restoration', async () => {
    const f = fixture();
    const { lease } = await f.start();
    let restore!: () => void;
    const restoration = new Promise<void>((resolve) => {
      restore = resolve;
    });
    f.deps.stopHostMute = vi.fn(() => restoration);
    f.deps.releaseInput = vi.fn(async () => {});
    const pending = f.host.request('phone', {
      op: 'viewerDisplay',
      lease,
      width: 900,
      height: 1600,
    });
    const rejected = expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    f.host.stop('phone');
    restore();
    await rejected;
    expect(f.deps.releaseInput).not.toHaveBeenCalled();
    expect(f.deps.createViewerDisplay).not.toHaveBeenCalled();
  });
  it.each(['stop', 'restoreViewerDisplay'] as const)(
    'restores the original system mode after switching from a system mode to fit on %s',
    async (ending) => {
      const f = fixture();
      let modeId = '10';
      f.deps.displayModes = async () => [
        { id: '10', width: 1920, height: 1080, current: modeId === '10' },
        { id: '20', width: 3840, height: 2160, current: modeId === '20' },
      ];
      f.deps.resolution = vi.fn(async (_display, mode, before) => {
        before();
        modeId = mode;
      });
      vi.mocked(f.handle.restore!).mockResolvedValue({
        id: '1',
        name: 'Main',
        width: 3840,
        height: 2160,
      });
      const { lease } = await f.start();
      await f.host.request('phone', { op: 'resolution', lease, modeId: '20', temporary: true });
      await f.host.request('phone', { op: 'control', lease, enabled: true });
      await f.host.request('phone', { op: 'viewerDisplay', lease, width: 900, height: 1600 });
      await f.host.request('phone', { op: 'control', lease, enabled: true });
      const result = await f.host.request('phone', { op: ending, lease });
      if (ending === 'stop') await f.start();
      else expect(result).toMatchObject({ display: { width: 1920, height: 1080 } });
      expect(modeId).toBe('10');
    },
  );
  it('hides the helper display during and across stopped-lease restoration', async () => {
    const f = fixture();
    const lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    const caps = await f.deps.capabilities();
    caps.displays.push({ id: '2', name: 'Viewer', width: 900, height: 1600 });
    f.deps.capabilities = async () => caps;
    let finish!: () => void;
    f.handle.restore = () =>
      new Promise((resolve) => {
        finish = () => resolve(lease.display);
      });
    f.host.stop('phone');
    expect(await f.host.request('other', { op: 'capabilities' })).toMatchObject({
      displays: [{ id: '1' }],
    });
    let read!: () => void;
    f.deps.capabilities = () =>
      new Promise((resolve) => {
        read = () => resolve(caps);
      });
    const pending = f.host.request('other', { op: 'capabilities' });
    finish();
    await Promise.resolve();
    await Promise.resolve();
    read();
    expect(await pending).toMatchObject({ displays: [{ id: '1' }] });
  });
  it('retires the handle when the source display was unplugged', async () => {
    const f = fixture(),
      lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    const restore = vi.mocked(f.handle.restore!);
    restore.mockResolvedValue({ id: '1', name: 'Display', width: 0, height: 0 });
    await f.host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    await f.host.request('phone', { op: 'restoreViewerDisplay', lease: lease.lease });
    expect(restore).toHaveBeenCalledOnce();
  });
  it('enumerates source modes across matching, repeated resizing and restoration', async () => {
    const f = fixture(),
      lease = await f.start();
    const modes = [{ id: '400', width: 3840, height: 2160, current: false }];
    f.deps.displayModes = vi.fn(async (id) => (id === '1' ? modes : []));
    for (const op of ['viewerDisplay', 'viewerDisplay', 'restoreViewerDisplay'] as const) {
      await f.host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
      await f.host.request('phone', { op, lease: lease.lease, width: 900, height: 1600 });
      expect(await f.host.request('phone', { op: 'displayModes', lease: lease.lease })).toEqual(
        modes,
      );
      expect(f.deps.displayModes).toHaveBeenLastCalledWith('1');
    }
  });

  it.each(['success', 'cancel', 'failure'] as const)(
    'restores before applying a system mode to the source (%s)',
    async (outcome) => {
      const f = fixture(),
        lease = await f.start();
      await f.host.request('phone', {
        op: 'viewerDisplay',
        lease: lease.lease,
        width: 900,
        height: 1600,
      });
      await f.host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
      let settle!: () => void;
      const restoration = new Promise<RemoteDesktopLease['display']>((resolve, reject) => {
        settle = () =>
          outcome === 'failure' ? reject(new Error('RESTORE_FAILED')) : resolve(lease.display);
      });
      f.handle.restore = vi.fn(() => restoration);
      f.deps.resolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());
      const pending = f.host.request('phone', {
        op: 'resolution',
        lease: lease.lease,
        modeId: '400',
      });
      expect(f.deps.resolution).not.toHaveBeenCalled();
      await expect(
        f.host.request('other', { op: 'start', displayId: '1', takeover: true }),
      ).rejects.toThrow('DESKTOP_BUSY');
      if (outcome === 'cancel') f.host.stop('phone');
      settle();
      if (outcome === 'success') {
        await pending;
        expect(f.deps.resolution).toHaveBeenCalledWith('1', '400', expect.any(Function));
        expect(f.handle.restore).toHaveBeenCalledOnce();
      } else {
        await expect(pending).rejects.toThrow(
          outcome === 'cancel' ? 'DESKTOP_LEASE_EXPIRED' : 'RESTORE_FAILED',
        );
        expect(f.deps.resolution).not.toHaveBeenCalled();
      }
      expect(f.host.state).toBeNull();
    },
  );

  it.each([false, true])(
    'waits for restored geometry before starting a new lease (takeover=%s)',
    async (takeover) => {
      const f = fixture(),
        lease = await f.start();
      await f.host.request('phone', {
        op: 'viewerDisplay',
        lease: lease.lease,
        width: 900,
        height: 1600,
      });
      let finish!: () => void;
      let restored = false;
      f.deps.capabilities = async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'darwin',
        displays: [
          { id: '1', name: 'Main', width: restored ? 1920 : 900, height: restored ? 1080 : 1600 },
        ],
      });
      f.handle.restore = vi.fn(
        () =>
          new Promise<RemoteDesktopLease['display']>((resolve) => {
            finish = () => {
              restored = true;
              resolve({ id: '1', name: 'Main', width: 1920, height: 1080 });
            };
          }),
      );
      if (!takeover) f.host.stop('phone');
      const pending = f.host.request('other', { op: 'start', displayId: '1', takeover });
      await Promise.resolve();
      expect(f.host.state).toBeNull();
      expect(f.handle.restore).toHaveBeenCalledOnce();
      await expect(f.host.request('third', { op: 'start', displayId: '1' })).rejects.toThrow(
        'DESKTOP_BUSY',
      );
      finish();
      const next = (await pending) as RemoteDesktopLease;
      expect(next.display).toMatchObject({ id: '1', width: 1920, height: 1080 });
      expect(f.host.hasLease(next.lease)).toBe(true);
    },
  );

  it('retains failed restoration for retry and does not accept a stale display', async () => {
    const f = fixture(),
      lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    vi.mocked(f.handle.restore!).mockRejectedValueOnce(new Error('DISPLAY_NOT_RESTORED'));
    f.host.stop();
    await expect(f.start()).rejects.toThrow('DISPLAY_NOT_RESTORED');
    expect(f.host.state).toBeNull();
    await f.start();
    expect(f.handle.restore).toHaveBeenCalledTimes(2);
  });
  it('finishes restoration on exit without waiting for another connection', async () => {
    const f = fixture(),
      lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    f.host.stop();
    await Promise.resolve();
    await Promise.resolve();
    expect(f.handle.restore).toHaveBeenCalledOnce();
    vi.mocked(f.handle.restore!).mockRejectedValue(new Error('LOCAL_MODE_CHANGED'));
    await f.start();
    expect(f.handle.restore).toHaveBeenCalledOnce();
  });
  it('waits for held inputs to release and cancels before creating a display after disconnect', async () => {
    const f = fixture(),
      lease = await f.start();
    let release!: () => void;
    f.deps.releaseInput = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    expect(f.deps.createViewerDisplay).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.host.stop('phone');
    release();
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(f.deps.createViewerDisplay).not.toHaveBeenCalled();
  });
  it('keeps the lease, replaces geometry and requires fresh control before input', async () => {
    const f = fixture(),
      lease = await f.start();
    const result = await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    expect(result).toEqual({
      lease: lease.lease,
      display: { id: '2', name: 'Viewer', width: 900, height: 1600 },
      controlling: false,
      viewerDisplayRequest: { width: 900, height: 1600 },
    });
    expect(f.host.hasLease(lease.lease)).toBe(true);
    await expect(
      f.host.request('phone', {
        op: 'input',
        lease: lease.lease,
        sequence: 1,
        events: [{ kind: 'move', x: 0.5, y: 0.5 }],
      }),
    ).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await f.host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    expect(f.deps.startInput).toHaveBeenLastCalledWith('2');
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 1600,
      height: 900,
    });
    expect(f.deps.createViewerDisplay).toHaveBeenCalledTimes(1);
    f.host.stop();
    expect(f.handle.dispose).toHaveBeenCalledOnce();
  });

  it('restores the original display without replacing the lease and can match again', async () => {
    const f = fixture(),
      lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    await expect(
      f.host.request('phone', { op: 'restoreViewerDisplay', lease: lease.lease }),
    ).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await f.host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    const result = await f.host.request('phone', {
      op: 'restoreViewerDisplay',
      lease: lease.lease,
    });
    expect(result).toEqual({
      lease: lease.lease,
      controlling: false,
      display: { id: '1', name: 'Main', width: 1920, height: 1080 },
    });
    expect(f.handle.restore).toHaveBeenCalledOnce();
    expect(f.host.hasLease(lease.lease)).toBe(true);
    expect(f.host.displayGeometryMatches('1', 1920, 1080)).toBe(true);
    await f.host.request('phone', { op: 'control', lease: lease.lease, enabled: true });
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 1600,
      height: 900,
    });
    expect(f.deps.createViewerDisplay).toHaveBeenCalledTimes(2);
  });

  it('rejects view-only and foreign peers without changing displays', async () => {
    const f = fixture(),
      lease = await f.start(false);
    const request = { op: 'viewerDisplay', lease: lease.lease, width: 900, height: 1600 };
    await expect(f.host.request('phone', request)).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await expect(f.host.request('other', request)).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(f.deps.createViewerDisplay).not.toHaveBeenCalled();
  });

  it('disposes a late native handle after disconnect and cannot revive the lease', async () => {
    const f = fixture(),
      lease = await f.start();
    let resolve!: (handle: ViewerDisplayHandle) => void;
    f.deps.createViewerDisplay = () =>
      new Promise((done) => {
        resolve = done;
      });
    const pending = f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    f.host.stop('phone');
    resolve(f.handle);
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(f.handle.dispose).toHaveBeenCalledOnce();
    expect(f.handle.resize).not.toHaveBeenCalled();
    expect(f.host.state).toBeNull();
  });

  it('drops old geometry input/frames while resizing and bounds concurrent changes', async () => {
    const f = fixture(),
      lease = await f.start();
    let finish!: () => void;
    f.handle.resize = () =>
      new Promise((resolve) => {
        finish = () => resolve({ id: '2', name: 'Viewer', width: 900, height: 1600 });
      });
    const request = { op: 'viewerDisplay', lease: lease.lease, width: 900, height: 1600 };
    const pending = f.host.request('phone', request);
    await Promise.resolve();
    expect(f.host.changingDisplay).toBe(true);
    await expect(f.host.request('phone', request)).rejects.toThrow('DESKTOP_DISPLAY_BUSY');
    await expect(
      f.host.request('other', { op: 'start', displayId: '1', takeover: true }),
    ).rejects.toThrow('DESKTOP_BUSY');
    f.host.input(lease.lease, 1, [{ kind: 'move', x: 0.5, y: 0.5 }]);
    expect(f.deps.input).not.toHaveBeenCalled();
    expect(await f.host.request('phone', { op: 'frame', lease: lease.lease })).toEqual({
      jpeg: null,
    });
    finish();
    await pending;
    expect(f.host.changingDisplay).toBe(false);
  });

  it('ends the lease and releases the temporary display on native failure', async () => {
    const f = fixture(),
      lease = await f.start();
    f.handle.resize = async () => {
      throw new Error('DISPLAY_MIRROR_FAILED');
    };
    await expect(
      f.host.request('phone', {
        op: 'viewerDisplay',
        lease: lease.lease,
        width: 900,
        height: 1600,
      }),
    ).rejects.toThrow();
    expect(f.handle.dispose).toHaveBeenCalledOnce();
    expect(f.host.state).toBeNull();
  });

  it('tracks updated headless display id across temporaryResolution, restoreViewerDisplay, and permanent resolution', async () => {
    const f = fixture();
    let currentDisplayId = '50';
    f.deps.capabilities = async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: [{ id: currentDisplayId, name: 'Display 1', width: 1920, height: 1080 }],
    });
    f.deps.displayModes = vi.fn(async (id) =>
      id === currentDisplayId
        ? [
            { id: '1', width: 1920, height: 1080, current: true },
            { id: '2', width: 1440, height: 900, current: false },
          ]
        : [],
    );
    f.deps.resolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());
    f.deps.restoreResolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());

    const lease = (await f.host.request('phone', {
      op: 'start',
      displayId: '50',
      control: true,
    })) as RemoteDesktopLease;
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 1600,
      height: 900,
      control: true,
    });
    vi.mocked(f.handle.restore!).mockImplementationOnce(async () => {
      currentDisplayId = '52';
      return { id: '52', name: 'Display 1', width: 1920, height: 1080 };
    });

    await f.host.request('phone', {
      op: 'resolution',
      lease: lease.lease,
      modeId: '2',
      temporary: true,
      control: true,
    });
    expect(f.deps.displayModes).toHaveBeenLastCalledWith('52');
    expect(f.deps.resolution).toHaveBeenLastCalledWith(
      '52',
      '2',
      expect.any(Function),
      expect.objectContaining({ id: '2' }),
    );

    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 1280,
      height: 720,
      control: true,
    });
    vi.mocked(f.handle.restore!).mockImplementationOnce(async () => {
      currentDisplayId = '54';
      return { id: '54', name: 'Display 1', width: 1440, height: 900 };
    });

    await f.host.request('phone', {
      op: 'restoreViewerDisplay',
      lease: lease.lease,
      control: true,
    });
    expect(f.deps.restoreResolution).toHaveBeenCalledWith(
      '54',
      '1',
      expect.any(Function),
      expect.objectContaining({ modeId: '1' }),
    );
  });

  it('does not revert a permanent resolution switch back to an earlier temporary resolution', async () => {
    const f = fixture();
    const lease = await f.start();
    f.deps.displayModes = async () => [
      { id: '1', width: 1920, height: 1080, current: true },
      { id: '2', width: 1440, height: 900, current: false },
      { id: '3', width: 1280, height: 720, current: false },
    ];
    f.deps.resolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());
    f.deps.restoreResolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());

    await f.host.request('phone', {
      op: 'resolution',
      lease: lease.lease,
      modeId: '2',
      temporary: true,
      control: true,
    });
    await f.host.request('phone', {
      op: 'resolution',
      lease: lease.lease,
      modeId: '3',
    });
    await f.host.stopAndRestore();
    expect(f.deps.restoreResolution).not.toHaveBeenCalled();
  });

  it('allows takeover start when an active viewer display temporarily hides the source display', async () => {
    const f = fixture();
    let mirrored = false;
    f.deps.capabilities = async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: mirrored
        ? [{ id: '2', name: 'Cindy Remote Desktop', width: 900, height: 1600 }]
        : [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
    });
    vi.mocked(f.handle.resize).mockImplementation(async (width, height) => {
      mirrored = true;
      return { id: '2', name: 'Cindy Remote Desktop', width, height };
    });
    vi.mocked(f.handle.restore!).mockImplementation(async () => {
      mirrored = false;
      return { id: '1', name: 'Main', width: 1920, height: 1080 };
    });
    const lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    const taken = (await f.host.request('other', {
      op: 'start',
      displayId: '1',
      takeover: true,
    })) as RemoteDesktopLease;
    expect(taken.display).toEqual({ id: '1', name: 'Main', width: 1920, height: 1080 });
  });

  it.each(['phone', 'other'])(
    'takes over from %s with a remembered unplugged source on a dual-display host',
    async (peer) => {
      const f = fixture();
      const caps = await f.deps.capabilities();
      const source = caps.displays[0]!;
      const remaining = { id: '3', name: 'External', width: 2560, height: 1440 };
      f.deps.multiDisplay = true;
      f.deps.capabilities = async () => ({ ...caps, displays: [source, remaining] });
      const { lease } = await f.start();
      await f.host.request('phone', { op: 'viewerDisplay', lease, width: 900, height: 1600 });
      f.deps.capabilities = async () => ({
        ...caps,
        displays: [{ id: '2', name: 'Viewer', width: 900, height: 1600 }, remaining],
      });
      vi.mocked(f.handle.restore!).mockImplementation(async () => {
        f.deps.capabilities = async () => ({ ...caps, displays: [remaining] });
        // Non-headless macOS restore reports the original ID even after unplugging.
        return source;
      });
      const viewer = new RemoteDesktopViewerSession(
        <T,>(req: unknown) => f.host.request(peer, req) as Promise<T>,
      );
      const taken = await viewer.connect({
        isCurrent: () => true,
        displayId: source.id,
        takeover: true,
        multiDisplay: true,
        control: true,
      });
      expect(taken.lease.display).toEqual(remaining);
    },
  );

  it('defaults takeover to a remaining display when the mirrored source is unplugged', async () => {
    const f = fixture();
    const { lease } = await f.start();
    await f.host.request('phone', { op: 'viewerDisplay', lease, width: 900, height: 1600 });
    const remaining = { id: '3', name: 'External', width: 2560, height: 1440 };
    const caps = await f.deps.capabilities();
    f.deps.capabilities = async () => ({
      ...caps,
      displays: [{ id: '2', name: 'Viewer', width: 900, height: 1600 }, remaining],
    });
    vi.mocked(f.handle.restore!).mockImplementation(async () => {
      f.deps.capabilities = async () => ({ ...caps, displays: [remaining] });
      return remaining;
    });
    const advertised = (await f.host.request('other', { op: 'capabilities' })) as typeof caps;
    expect(advertised.displays[0]).toEqual(remaining);
    const taken = (await f.host.request('other', {
      op: 'start',
      displayId: advertised.displays[0]!.id,
      takeover: true,
    })) as RemoteDesktopLease;
    expect(taken.display).toEqual(remaining);
  });

  it.each([false, true])(
    'keeps same-peer reconnect and takeover working on a dual-display host with multiDisplay while viewer display is active (source unplugged: %s)',
    async (unplugged) => {
      const f = fixture();
      const source = { id: '1', name: 'Main', width: 1920, height: 1080 };
      const remaining = { id: '3', name: 'External', width: 2560, height: 1440 };
      let mirrored = false;
      f.deps.multiDisplay = true;
      f.deps.windowDisplay = {
        switchInput: vi.fn(async () => true),
        moveHere: vi.fn(async () => false),
        notify: vi.fn(),
      };
      f.deps.capabilities = async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'darwin',
        displays: mirrored
          ? [{ id: '2', name: 'Viewer', width: 900, height: 1600 }, remaining]
          : [source, remaining],
      });
      vi.mocked(f.handle.resize).mockImplementation(async (width, height) => {
        mirrored = true;
        return { id: '2', name: 'Viewer', width, height };
      });
      vi.mocked(f.handle.restore!).mockImplementation(async () => {
        mirrored = false;
        f.deps.capabilities = async () => ({
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'darwin',
          displays: unplugged ? [remaining] : [source, remaining],
        });
        return unplugged ? remaining : source;
      });
      const { lease } = await f.start();
      await f.host.request('phone', { op: 'viewerDisplay', lease, width: 900, height: 1600 });

      const advertised = (await f.host.request('phone', { op: 'capabilities' })) as {
        displays: Array<{ id: string }>;
        multiDisplay?: boolean;
        windowDisplay?: boolean;
      };
      expect(advertised.displays[0]).toEqual(remaining);
      expect(advertised.displays).toEqual([remaining]);
      expect(advertised.multiDisplay).toBeUndefined();
      expect(advertised.windowDisplay).toBeUndefined();

      await expect(
        f.host.request('phone', {
          op: 'start',
          displayId: advertised.displays[0]!.id,
          ...(advertised.multiDisplay ? { multiDisplay: true } : {}),
        }),
      ).rejects.toThrow('DESKTOP_BUSY');

      const taken = (await f.host.request('phone', {
        op: 'start',
        displayId: advertised.displays[0]!.id,
        takeover: true,
        ...(advertised.multiDisplay ? { multiDisplay: true } : {}),
      })) as RemoteDesktopLease;
      expect(taken.display).toEqual(remaining);
    },
  );

  it('keeps the source display advertised and takeover-capable while the viewer display is active', async () => {
    const f = fixture();
    let mirrored = false;
    f.deps.capabilities = async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: mirrored
        ? [{ id: '2', name: 'Cindy Remote Desktop', width: 900, height: 1600 }]
        : [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
    });
    vi.mocked(f.handle.resize).mockImplementation(async (width, height) => {
      mirrored = true;
      return { id: '2', name: 'Cindy Remote Desktop', width, height };
    });
    vi.mocked(f.handle.restore!).mockImplementation(async () => {
      mirrored = false;
      return { id: '1', name: 'Main', width: 1920, height: 1080 };
    });
    const lease = await f.start();
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease.lease,
      width: 900,
      height: 1600,
    });
    expect(await f.host.request('other', { op: 'capabilities' })).toMatchObject({
      displays: [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
    });
    const taken = (await f.host.request('other', {
      op: 'start',
      displayId: '1',
      takeover: true,
    })) as RemoteDesktopLease;
    expect(taken.display).toEqual({ id: '1', name: 'Main', width: 1920, height: 1080 });
  });

  it('preserves a headless replacement display id when restoring originalResolution during stop cleanup and failed permanent switch', async () => {
    const f = fixture();
    let currentDisplayId = '50';
    f.deps.capabilities = async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: [{ id: currentDisplayId, name: 'Display 1', width: 1920, height: 1080 }],
    });
    f.deps.displayPresent = vi.fn(async (id) => id === currentDisplayId);
    f.deps.displayModes = vi.fn(async (id) =>
      id === currentDisplayId
        ? [
            { id: '1', width: 1920, height: 1080, current: true },
            { id: '2', width: 1440, height: 900, current: false },
          ]
        : [],
    );
    f.deps.resolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());
    f.deps.restoreResolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());

    const lease1 = (await f.host.request('phone', {
      op: 'start',
      displayId: '50',
      control: true,
    })) as RemoteDesktopLease;
    await f.host.request('phone', {
      op: 'resolution',
      lease: lease1.lease,
      modeId: '2',
      temporary: true,
      control: true,
    });
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease1.lease,
      width: 1600,
      height: 900,
      control: true,
    });
    vi.mocked(f.handle.restore!).mockImplementationOnce(async () => {
      currentDisplayId = '52';
      return { id: '52', name: 'Display 1', width: 1440, height: 900 };
    });

    await f.host.stopAndRestore();
    expect(f.deps.displayPresent).toHaveBeenCalledWith('52');
    expect(f.deps.restoreResolution).toHaveBeenCalledWith(
      '52',
      '1',
      expect.any(Function),
      expect.objectContaining({ displayId: '52', modeId: '1' }),
    );

    vi.mocked(f.deps.displayPresent).mockClear();
    vi.mocked(f.deps.restoreResolution).mockClear();

    const lease2 = (await f.host.request('phone', {
      op: 'start',
      displayId: '52',
      control: true,
    })) as RemoteDesktopLease;
    await f.host.request('phone', {
      op: 'resolution',
      lease: lease2.lease,
      modeId: '2',
      temporary: true,
      control: true,
    });
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease2.lease,
      width: 1600,
      height: 900,
      control: true,
    });
    vi.mocked(f.handle.restore!).mockImplementationOnce(async () => {
      currentDisplayId = '54';
      return { id: '54', name: 'Display 1', width: 1440, height: 900 };
    });
    vi.mocked(f.deps.resolution).mockRejectedValueOnce(new Error('DESKTOP_DISPLAY_MODE_MISSING'));

    await expect(
      f.host.request('phone', {
        op: 'resolution',
        lease: lease2.lease,
        modeId: '999',
      }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');
    await f.host.stopAndRestore();
    expect(f.deps.displayPresent).toHaveBeenCalledWith('54');
    expect(f.deps.restoreResolution).toHaveBeenCalledWith(
      '54',
      '1',
      expect.any(Function),
      expect.objectContaining({ displayId: '54', modeId: '1' }),
    );
  });

  it('carries a headless replacement display id into takeover and in-flight post-stop start without admitting unrelated display ids', async () => {
    const f = fixture();
    let currentDisplayId = '50';
    let virtualActive = false;
    f.deps.capabilities = async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: virtualActive
        ? [{ id: '51', name: 'Cindy Remote Desktop', width: 1600, height: 900 }]
        : [{ id: currentDisplayId, name: 'Display 1', width: 1920, height: 1080 }],
    });
    f.deps.displayPresent = vi.fn(async (id) => !virtualActive && id === currentDisplayId);
    f.deps.displayModes = vi.fn(async (id) =>
      id === currentDisplayId
        ? [
            { id: '1', width: 1920, height: 1080, current: true },
            { id: '2', width: 1440, height: 900, current: false },
          ]
        : [],
    );
    f.deps.resolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());
    f.deps.restoreResolution = vi.fn(async (_id, _mode, beforeChange) => beforeChange());
    vi.mocked(f.handle.resize).mockImplementation(async (width, height) => {
      virtualActive = true;
      return { id: '51', name: 'Cindy Remote Desktop', width, height };
    });

    const lease1 = (await f.host.request('phone', {
      op: 'start',
      displayId: '50',
      control: true,
    })) as RemoteDesktopLease;
    await f.host.request('phone', {
      op: 'resolution',
      lease: lease1.lease,
      modeId: '2',
      temporary: true,
      control: true,
    });
    await f.host.request('phone', {
      op: 'viewerDisplay',
      lease: lease1.lease,
      width: 1600,
      height: 900,
      control: true,
    });

    await expect(
      f.host.request('other', { op: 'start', displayId: '999', takeover: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    expect(f.host.state?.peer).toBe('phone');

    vi.mocked(f.handle.restore!).mockImplementationOnce(async () => {
      virtualActive = false;
      currentDisplayId = '52';
      return { id: '52', name: 'Display 1', width: 1920, height: 1080 };
    });

    const taken = (await f.host.request('other', {
      op: 'start',
      displayId: '50',
      takeover: true,
      control: true,
    })) as RemoteDesktopLease;
    expect(taken.display).toEqual({ id: '52', name: 'Display 1', width: 1920, height: 1080 });
    expect(f.deps.restoreResolution).toHaveBeenCalledWith(
      '52',
      '1',
      expect.any(Function),
      expect.objectContaining({ displayId: '52', modeId: '1' }),
    );

    await f.host.request('other', {
      op: 'viewerDisplay',
      lease: taken.lease,
      width: 1600,
      height: 900,
      control: true,
    });
    let finishRestore!: () => void;
    vi.mocked(f.handle.restore!).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRestore = () => {
            virtualActive = false;
            currentDisplayId = '54';
            resolve({ id: '54', name: 'Display 1', width: 1920, height: 1080 });
          };
        }),
    );

    void f.host.stop('other', false, 'remote-stop');
    const resuming = f.host.request('other', {
      op: 'start',
      displayId: '52',
      resume: true,
      control: true,
    }) as Promise<RemoteDesktopLease>;
    await vi.waitFor(() => expect(finishRestore).toBeTypeOf('function'));
    finishRestore();
    const resumed = await resuming;
    expect(resumed.display).toEqual({ id: '54', name: 'Display 1', width: 1920, height: 1080 });

    await f.host.request('other', {
      op: 'viewerDisplay',
      lease: resumed.lease,
      width: 1600,
      height: 900,
      control: true,
    });
    vi.mocked(f.handle.restore!).mockImplementationOnce(async () => {
      virtualActive = false;
      currentDisplayId = '56';
      return { id: '56', name: 'Display 1', width: 1920, height: 1080 };
    });
    await f.host.stop('other', false, 'remote-stop');
    await vi.waitFor(() => expect(currentDisplayId).toBe('56'));
    const resumedAfterRestore = (await f.host.request('other', {
      op: 'start',
      displayId: '54',
      resume: true,
    })) as RemoteDesktopLease;
    expect(resumedAfterRestore.display).toEqual({
      id: '56',
      name: 'Display 1',
      width: 1920,
      height: 1080,
    });
    await f.host.stop('other', false, 'remote-stop');
    await expect(
      f.host.request('other', { op: 'start', displayId: '54', resume: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
  });
});

it('acknowledges requested dimensions separately from actual host geometry', async () => {
  const f = fixture();
  const { lease } = await f.start();
  vi.mocked(f.handle.resize).mockResolvedValue({
    id: '2',
    name: 'Viewer',
    width: 960,
    height: 710,
  });
  await expect(
    f.host.request('phone', { op: 'viewerDisplay', lease, width: 1920, height: 1420 }),
  ).resolves.toEqual({
    lease,
    controlling: false,
    display: { id: '2', name: 'Viewer', width: 960, height: 710 },
    viewerDisplayRequest: { width: 1920, height: 1420 },
  });
  expect(f.host.hasLease(lease)).toBe(true);
  await f.host.request('phone', { op: 'control', lease, enabled: true });
  expect(f.deps.startInput).toHaveBeenLastCalledWith('2');
  f.host.stop('phone');
});

describe('viewer-sized desktop with live video', () => {
  it.each(['viewerDisplay', 'restoreViewerDisplay'] as const)(
    '%s keeps the stream on the changed display when requested',
    async (op) => {
      const f = fixture();
      f.deps.pauseVideo = vi.fn(() => true);
      f.deps.resumeVideo = vi.fn(async () => true);
      const { lease } = await f.start();
      if (op === 'restoreViewerDisplay') {
        await f.host.request('phone', { op: 'viewerDisplay', lease, width: 900, height: 1600 });
        await f.host.request('phone', { op: 'control', lease, enabled: true });
      }
      vi.mocked(f.deps.stopVideo).mockClear();
      vi.mocked(f.deps.resumeVideo!).mockClear();
      const result = (await f.host.request('phone', {
        op,
        lease,
        width: 900,
        height: 1600,
        keepVideo: true,
      })) as RemoteDesktopLease;
      expect(result.videoKept).toBe(true);
      expect(f.deps.stopVideo).not.toHaveBeenCalled();
      expect(f.deps.resumeVideo).toHaveBeenCalledWith(
        op === 'viewerDisplay'
          ? { id: '2', name: 'Viewer', width: 900, height: 1600 }
          : { id: '1', name: 'Main', width: 1920, height: 1080 },
      );
    },
  );
});
