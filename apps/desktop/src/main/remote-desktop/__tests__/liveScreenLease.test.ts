import { describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease, RemoteLiveScreen } from '@cindy/device-link';
import { RemoteDesktopController, type DesktopControllerDeps } from '../controller';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }),
}));

const listed: RemoteLiveScreen = {
  plugin: 'sim',
  pluginName: 'Simulator',
  id: 'UDID-1',
  name: 'iPhone 17',
  platform: 'ios',
  state: 'running',
  taskIds: ['task-1'],
};
const screen = {
  plugin: 'sim',
  id: 'UDID-1',
  name: 'iPhone 17',
  platform: 'ios' as const,
  cornerRadius: 0.13,
  maxTouches: 2,
  keyboard: true,
  buttons: [{ id: 'home', icon: 'home' as const, label: 'Home' }],
};

function harness(
  screenRecording: 'granted' | 'missing' = 'granted',
  offered: typeof screen = screen,
) {
  let ended: (() => void) | null = null;
  let shape: { width: number; height: number } | null = null;
  const watchers = new Set<(next: { width: number; height: number }) => void>();
  const liveScreens = {
    list: vi.fn(async () => [listed]),
    confirm: vi.fn(async () => listed),
    open: vi.fn(async (_plugin: string, _id: string, onEnded: () => void) => {
      ended = onEnded;
      return {
        screen: offered,
        width: 1179,
        height: 2556,
        shape: () => shape,
        watchShape: (listener: (next: { width: number; height: number }) => void) => {
          watchers.add(listener);
          return () => watchers.delete(listener);
        },
      };
    }),
    close: vi.fn(),
  };
  const deps: DesktopControllerDeps = {
    authorized: () => true,
    capabilities: async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
      permissions: { screenRecording, accessibility: 'missing' },
    }),
    frame: vi.fn(async () => 'jpeg'),
    startInput: vi.fn(async () => {}),
    input: vi.fn(),
    stopInput: vi.fn(),
    stopVideo: vi.fn(),
    lockScreen: vi.fn(async () => {}),
    offer: vi.fn(async () => 'answer'),
    changed: vi.fn(),
    liveScreens,
  };
  const controller = new RemoteDesktopController(deps);
  const start = (extra: Record<string, unknown> = {}) =>
    controller.request('phone', {
      op: 'start',
      displayId: 'live-screen',
      screen: { plugin: 'sim', id: 'UDID-1' },
      ...extra,
    }) as Promise<RemoteDesktopLease>;
  return {
    controller,
    deps,
    liveScreens,
    start,
    end: () => ended?.(),
    turn: (next: typeof shape) => {
      shape = next;
      if (next) for (const watcher of [...watchers]) watcher(next);
    },
  };
}

describe('live screen leases', () => {
  it('advertises and lists screens only with a provider, after authorization', async () => {
    const h = harness();
    expect(await h.controller.request('phone', { op: 'capabilities' })).toMatchObject({
      liveScreens: true,
    });
    expect(await h.controller.request('phone', { op: 'screens' })).toEqual({ screens: [listed] });
    const plain = new RemoteDesktopController({ ...h.deps, liveScreens: undefined });
    expect(await plain.request('phone', { op: 'capabilities' })).not.toHaveProperty('liveScreens');
    await expect(plain.request('phone', { op: 'screens' })).rejects.toThrow(
      'DESKTOP_SCREEN_UNAVAILABLE',
    );
    const revoked = new RemoteDesktopController({ ...h.deps, authorized: () => false });
    await expect(revoked.request('phone', { op: 'screens' })).rejects.toThrow('DESKTOP_DISABLED');
  });

  it('starts as the screen it was asked for, with control and no desktop permission or input helper', async () => {
    const h = harness('missing');
    const lease = await h.start({ control: true });
    expect(h.liveScreens.open).toHaveBeenCalledWith('sim', 'UDID-1', expect.any(Function), undefined, {
      resume: false,
    });
    expect(h.liveScreens.confirm).not.toHaveBeenCalled();
    expect(lease).toMatchObject({
      controlling: true,
      screen,
      display: { id: 'live-screen:UDID-1', name: 'iPhone 17', width: 1179, height: 2556 },
    });
    expect(h.deps.startInput).not.toHaveBeenCalled();
    expect(h.controller.liveScreen(lease.lease)).toEqual(screen);
  });

  it('forwards resume to liveScreens.open so reconnects keep list backoff intact', async () => {
    const h = harness();
    await h.start({ resume: true });
    expect(h.liveScreens.open).toHaveBeenCalledWith(
      'sim',
      'UDID-1',
      expect.any(Function),
      undefined,
      { resume: true },
    );
  });

  it('passes device input to the host and refuses desktop pointers, and the reverse for desktops', async () => {
    const h = harness();
    const { lease } = await h.start({ control: true });
    const touch = { kind: 'touch', touches: [{ id: 0, x: 0.5, y: 0.5, phase: 'began' }] };
    h.controller.input(lease, 1, [
      touch,
      { kind: 'press', button: 'home' },
      { kind: 'text', text: '你好' },
    ]);
    expect(h.deps.input).toHaveBeenCalledOnce();
    expect(() => h.controller.input(lease, 2, [{ kind: 'move', x: 0, y: 0 }])).toThrow(
      'INVALID_REQUEST',
    );

    const desktop = harness();
    const plain = (await desktop.controller.request('phone', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as RemoteDesktopLease;
    expect(() => desktop.controller.input(plain.lease, 1, [touch])).toThrow('INVALID_REQUEST');
  });

  it('refuses a keyboard the device does not offer, and takes one it does', async () => {
    const mute = harness('granted', { ...screen, keyboard: false });
    const { lease } = await mute.start({ control: true });
    expect(() =>
      mute.controller.input(lease, 1, [{ kind: 'key', code: 'KeyA', down: true }]),
    ).toThrow('INVALID_REQUEST');
    expect(() => mute.controller.input(lease, 2, [{ kind: 'text', text: 'hi' }])).toThrow(
      'INVALID_REQUEST',
    );
    expect(mute.deps.input).not.toHaveBeenCalled();
    const typing = harness();
    const open = await typing.start({ control: true });
    typing.controller.input(open.lease, 1, [{ kind: 'text', text: 'hi' }]);
    expect(typing.deps.input).toHaveBeenCalledOnce();
  });

  it('forwards only buttons and as many fingers as the device offered', async () => {
    const h = harness();
    const { lease } = await h.start({ control: true });
    const finger = (id: number) => ({ id, x: 0.5, y: 0.5, phase: 'began' });
    expect(() =>
      h.controller.input(lease, 1, [{ kind: 'touch', touches: [finger(0), finger(1), finger(2)] }]),
    ).toThrow('INVALID_REQUEST');
    expect(h.deps.input).not.toHaveBeenCalled();
    expect(() => h.controller.input(lease, 2, [{ kind: 'press', button: 'power' }])).toThrow(
      'INVALID_REQUEST',
    );
    expect(h.deps.input).not.toHaveBeenCalled();
    h.controller.input(lease, 3, [{ kind: 'press', button: 'home' }]);
    expect(h.deps.input).toHaveBeenCalledOnce();
  });

  it('allows only operations that stay on the screen', async () => {
    const h = harness();
    const { lease } = await h.start({ control: true });
    expect(await h.controller.request('phone', { op: 'frame', lease })).toEqual({ jpeg: null });
    expect(h.deps.frame).not.toHaveBeenCalled();
    for (const request of [
      { op: 'clipboard', lease, action: 'copy' },
      { op: 'displayModes', lease },
      { op: 'privacyScreen', lease, enabled: true },
      { op: 'windowAction', lease, action: 'list' },
      { op: 'switchDisplay', lease, displayId: '2' },
      { op: 'moveWindowHere', lease },
    ])
      await expect(h.controller.request('phone', request)).rejects.toThrow('DESKTOP_SCREEN_ONLY');
    expect(
      await h.controller.request('phone', { op: 'heartbeat', lease, lockOnExit: true }),
    ).toEqual({
      controlling: true,
    });
    h.turn({ width: 2556, height: 1179 });
    expect(await h.controller.request('phone', { op: 'heartbeat', lease })).toEqual({
      controlling: true,
      shape: { width: 2556, height: 1179 },
    });
    await h.controller.request('phone', { op: 'stop', lease, lockScreen: true });
    expect(h.deps.lockScreen).not.toHaveBeenCalled();
    expect(h.liveScreens.close).toHaveBeenCalledOnce();
    expect(h.controller.state).toBeNull();
  });

  it('answers a shape request as soon as the screen turns', async () => {
    const h = harness();
    const { lease } = await h.start({ control: true });
    h.turn({ width: 1179, height: 2556 });
    expect(await h.controller.request('phone', { op: 'screenShape', lease })).toEqual({
      shape: { width: 1179, height: 2556 },
    });
    const pending = h.controller.request('phone', {
      op: 'screenShape',
      lease,
      known: { width: 1179, height: 2556 },
    });
    h.turn({ width: 2556, height: 1179 });
    expect(await pending).toEqual({ shape: { width: 2556, height: 1179 } });
  });

  it('keeps one remote lease per computer: busy without takeover, replaced with it', async () => {
    const h = harness();
    await h.controller.request('phone', { op: 'start', displayId: '1' });
    await expect(h.start()).rejects.toThrow('DESKTOP_BUSY');
    expect(h.liveScreens.open).not.toHaveBeenCalled();
    const lease = await h.start({ takeover: true });
    expect(lease.screen?.id).toBe('UDID-1');
    expect(h.deps.stopVideo).toHaveBeenCalled();
    await h.controller.request('phone', { op: 'start', displayId: '1', takeover: true });
    expect(h.liveScreens.close).toHaveBeenCalledOnce();
  });

  describe('while a takeover confirms its screen', () => {
    async function confirming() {
      const h = harness();
      const { lease } = (await h.controller.request('tablet', { op: 'start', displayId: '1' })) as {
        lease: string;
      };
      let confirm!: () => void;
      h.liveScreens.confirm.mockImplementationOnce(
        () => new Promise((resolve) => { confirm = () => resolve(listed); }),
      );
      const takeover = h.start({ takeover: true });
      await vi.waitFor(() => expect(h.liveScreens.confirm).toHaveBeenCalledOnce());
      return { ...h, lease, takeover, confirm: () => confirm() };
    }

    it('leaves the current session fully usable', async () => {
      const h = await confirming();
      await h.controller.request('tablet', { op: 'control', lease: h.lease, enabled: true });
      expect(h.controller.state).toEqual({ peer: 'tablet', controlling: true });
      expect(h.deps.stopVideo).not.toHaveBeenCalled();
      h.confirm();
      await h.takeover;
      expect(h.controller.state?.peer).toBe('phone');
    });

    it('keeps the current session when the takeover is cancelled', async () => {
      const h = await confirming();
      await h.controller.stop('phone', false, 'peer-offline');
      h.confirm();
      await expect(h.takeover).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      expect(h.controller.hasLease(h.lease)).toBe(true);
      expect(h.deps.stopVideo).not.toHaveBeenCalled();
      expect(h.liveScreens.open).not.toHaveBeenCalled();
    });

    it('opens the screen when the current session ends on its own', async () => {
      const h = await confirming();
      await h.controller.request('tablet', { op: 'stop', lease: h.lease });
      expect(h.controller.state).toBeNull();
      h.confirm();
      const next = await h.takeover;
      expect(h.controller.hasLease(next.lease)).toBe(true);
      expect(h.liveScreens.open).toHaveBeenCalledOnce();
    });
  });

  it('ends the lease when the plugin drops the screen, and never keeps a lease whose open failed', async () => {
    const h = harness();
    await h.start();
    h.end();
    await Promise.resolve();
    expect(h.controller.state).toBeNull();

    h.liveScreens.open.mockRejectedValueOnce(new Error('DESKTOP_SCREEN_NOT_RUNNING'));
    await expect(h.start()).rejects.toThrow('DESKTOP_SCREEN_NOT_RUNNING');
    expect(h.controller.state).toBeNull();
  });
});

it.each(['relay', 'media'] as const)('refuses desktop field detection from a restricted lease over %s', async (source) => {
  const h = harness();
  h.deps.editableAt = vi.fn(async () => true);
  const { lease } = await h.start({ control: true });
  await h.controller.request('phone', {
    op: 'input', lease, sequence: 1, events: [{ kind: 'key', code: 'KeyA', key: 'a', down: true }],
  }, source);
  await expect(h.controller.request('phone', {
    op: 'editableClick', lease, sequence: 1,
  }, source)).rejects.toThrow('DESKTOP_SCREEN_ONLY');
  expect(h.deps.editableAt).not.toHaveBeenCalled();
});
