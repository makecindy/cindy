import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { REMOTE_DESKTOP_OFFER_BUDGET } from '@cindy/device-link';
import { screen } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  binary: vi.fn(),
  gnomeMonitor: vi.fn(),
  openKdeStream: vi.fn(),
  readOutputs: vi.fn(async (): Promise<Array<{ name: string; primary: boolean; normal: boolean; bounds: { x: number; y: number; width: number; height: number } }>> => []),
}));
vi.mock('node:child_process', () => ({ spawn: h.spawn, execFile: vi.fn() }));
vi.mock('../linuxCapture', () => ({ resolveLinuxCaptureBinary: h.binary }));
vi.mock('../linuxX11Modes', () => ({ linuxX11Modes: { readOutputs: h.readOutputs } }));
vi.mock('../gnomeDesktop', async (load) => ({
  ...(await load<typeof import('../gnomeDesktop')>()),
  resolveGnomeCaptureBinary: async () => '/gnome-capture',
  gnomeMonitor: h.gnomeMonitor,
}));
vi.mock('../kdeDesktop', () => ({
  KDE_DISPLAY: /^kde:[A-Za-z0-9_.-]{1,80}$/,
  openKdeStream: h.openKdeStream,
}));
vi.mock('../windowsHost', () => ({ openWindowsDesktopConnection: vi.fn() }));
import {
  NativeDesktopCapture,
  clearX11CaptureDisplayCache,
  resolveX11CaptureDisplay,
  x11CaptureDisplay,
} from '../nativeCapture';
const owners: NativeDesktopCapture[] = [];
beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  h.spawn.mockReset();
  h.binary.mockReset().mockResolvedValue('/capture');
  h.openKdeStream.mockReset();
});
afterEach(() => {
  owners.splice(0).forEach((o) => o.stop());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function makeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
}
function setup() {
  const child = makeChild();
  h.spawn.mockReturnValue(child);
  const owner = new NativeDesktopCapture();
  owners.push(owner);
  return { child, owner };
}
it('reuses one child for large bounded frames and releases it on cancellation', async () => {
  const { child, owner } = setup();
  const first = owner.frame('wayland-portal');
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn).toHaveBeenCalledWith('/capture', ['video', '1', '80'], { stdio: 'pipe' });
  await expect(owner.frame('wayland-portal')).resolves.toBeNull();
  const jpeg = 'a'.repeat(400000);
  child.stdout.write(jpeg + '\n');
  await expect(first).resolves.toBe(jpeg);
  const next = owner.frame('wayland-portal');
  child.stdout.write('anBlZw==\n');
  await expect(next).resolves.toBe('anBlZw==');
  expect(h.spawn).toHaveBeenCalledOnce();
  const late = owner.frame('wayland-portal');
  owner.stop();
  child.stdout.write('anBlZw==\n');
  await expect(late).resolves.toBeNull();
  expect(child.kill).toHaveBeenCalledOnce();
  expect(child.stdout.listenerCount('data')).toBe(0);
});
it('does not spawn after a cancelled asynchronous build', async () => {
  const { owner } = setup();
  let finish!: (value: string) => void;
  h.binary.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = owner.frame('wayland-portal');
  owner.stop();
  finish('/capture');
  await expect(pending).resolves.toBeNull();
  expect(h.spawn).not.toHaveBeenCalled();
});
it('stops oversized native replies', async () => {
  const { child, owner } = setup();
  const pending = owner.frame('wayland-portal');
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  child.stdout.write('a'.repeat(1500001));
  await expect(pending).resolves.toBeNull();
  expect(child.kill).toHaveBeenCalledOnce();
});
it('times out a stalled child and rejects unsupported display requests', async () => {
  const { child, owner } = setup();
  await expect(owner.frame('42')).resolves.toBeNull();
  expect(h.binary).not.toHaveBeenCalled();
  vi.useFakeTimers();
  const pending = owner.frame('wayland-portal');
  await vi.advanceTimersByTimeAsync(3000);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs - 3000);
  await expect(pending).resolves.toBeNull();
  expect(child.kill).toHaveBeenCalledOnce();
});
it('parses a bounded Linux cursor frame and applies requested encoding quality', async () => {
  const { child, owner } = setup();
  const pending = owner.frame('wayland-portal', true, {
    fps: 60,
    quality: 'hd',
    audio: false,
  });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn).toHaveBeenCalledWith('/capture', ['cursor-overlay', '1', '90'], {
    stdio: 'pipe',
  });
  const frame = { jpeg: 'anBlZw==', cursor: null };
  child.stdout.write(JSON.stringify(frame) + '\n');
  await expect(pending).resolves.toEqual(frame);
});
it('captures an X11 monitor by its root pixel rectangle and refuses ambiguous or oversized ones', async () => {
  vi.stubGlobal('process', {
    ...process,
    platform: 'linux',
    env: { ...process.env, DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' },
  });
  const left = { id: 1, scaleFactor: 2, bounds: { x: -960, y: 0, width: 960, height: 540 } };
  const main = { id: 2, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1280, height: 800 } };
  const displays = vi.spyOn(screen, 'getAllDisplays').mockReturnValue([left, main] as never);
  try {
    const { child, owner } = setup();
    const pending = owner.frame('2', true);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
    expect(h.spawn).toHaveBeenCalledWith(
      '/capture',
      ['cursor-overlay', '2', '80', 'x11:1920,0,2560,1600'],
      { stdio: 'pipe' },
    );
    const frame = {
      jpeg: 'anBlZw==',
      cursor: {
        visible: true,
        x: 0.5,
        y: 0.5,
        width: 12,
        height: 12,
        hotX: 2,
        hotY: 1,
        png: 'iVBORw0KGgoA',
        shape: 'text',
      },
    };
    child.stdout.write(JSON.stringify(frame) + '\n');
    await expect(pending).resolves.toEqual(frame);
    owner.stop();
    displays.mockReturnValue([{ ...left, scaleFactor: 1 }, main] as never);
    h.readOutputs.mockResolvedValueOnce([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 960, y: 0, width: 2560, height: 1600 } },
    ]);
    const mixed = setup();
    const mixedPending = mixed.owner.frame('2', true);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
    expect(h.spawn).toHaveBeenLastCalledWith(
      '/capture',
      ['cursor-overlay', '2', '80', 'x11:960,0,2560,1600'],
      { stdio: 'pipe' },
    );
    mixed.child.stdout.write(JSON.stringify(frame) + '\n');
    await expect(mixedPending).resolves.toEqual(frame);
    mixed.owner.stop();
    h.readOutputs.mockRejectedValueOnce(new Error('xrandr unavailable'));
    await expect(owner.frame('2', true)).resolves.toBeNull();
    const large = { id: 3, scaleFactor: 1, bounds: { x: 0, y: 0, width: 7680, height: 4320 } };
    displays.mockReturnValue([large] as never);
    expect(x11CaptureDisplay('3')).toBeNull();
    await expect(owner.frame('3', true)).resolves.toBeNull();
    expect(h.spawn).toHaveBeenCalledTimes(2);
  } finally {
    displays.mockRestore();
  }
});
it('restarts X11 capture with the local-only windows it must keep out', async () => {
  vi.stubGlobal('process', {
    ...process,
    platform: 'linux',
    env: { ...process.env, DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' },
  });
  const main = { id: 2, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 } };
  const displays = vi.spyOn(screen, 'getAllDisplays').mockReturnValue([main] as never);
  try {
    const { child, owner } = setup();
    owner.setExcludedWindows([41943041, 41943050]);
    const pending = owner.frame('2', true);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
    expect(h.spawn).toHaveBeenLastCalledWith(
      '/capture',
      ['cursor-overlay', '1', '80', 'x11:0,0,1280,800', 'exclude:41943041,41943050'],
      { stdio: 'pipe' },
    );
    child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
    await pending;
    owner.setExcludedWindows([]);
    expect(child.kill).toHaveBeenCalledOnce();
    void owner.frame('2', true);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
    expect(h.spawn).toHaveBeenLastCalledWith(
      '/capture',
      ['cursor-overlay', '1', '80', 'x11:0,0,1280,800'],
      { stdio: 'pipe' },
    );
  } finally {
    displays.mockRestore();
  }
});
it('records a GNOME monitor through its own helper with the monitor scale', async () => {
  h.gnomeMonitor.mockImplementation(async (id: string) => {
    if (id !== 'gnome:eDP-1') throw new Error('DESKTOP_DISPLAY_MISSING');
    return { id: 'eDP-1', name: '', x: 0, y: 0, width: 1280, height: 800, scale: 2, primary: true };
  });
  const { child, owner } = setup();
  await expect(owner.frame('gnome:HDMI-1', true)).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
  expect(h.spawn).not.toHaveBeenCalled();
  const pending = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn).toHaveBeenCalledWith(
    '/gnome-capture',
    ['cursor-overlay', '2', '80', 'gnome:eDP-1'],
    { stdio: 'pipe' },
  );
  expect(h.binary).not.toHaveBeenCalled();
  const frame = { jpeg: 'anBlZw==', cursor: null };
  child.stdout.write(JSON.stringify(frame) + '\n');
  await expect(pending).resolves.toEqual(frame);
});

it('reads a KDE monitor from the shared portal session and lets go when the helper exits', async () => {
  const release = vi.fn();
  h.openKdeStream.mockResolvedValue({ source: 'portal:40:51', scale: 1.5, release });
  const { child, owner } = setup();
  const pending = owner.frame('kde:DP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.openKdeStream).toHaveBeenCalledWith('kde:DP-1', undefined);
  expect(h.spawn).toHaveBeenCalledWith(
    '/gnome-capture',
    ['cursor-overlay', '1.5', '80', 'portal:40:51'],
    { stdio: 'pipe' },
  );
  child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(pending).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });
  owner.stop();
  expect(release).not.toHaveBeenCalled();
  child.emit('exit', 0);
  expect(release).toHaveBeenCalledOnce();
});

it('ends KDE viewing when the user stops remote control, and releases a cancelled start', async () => {
  const onUserStopped = vi.fn();
  const release = vi.fn();
  let opened!: (stream: unknown) => void;
  h.openKdeStream.mockImplementation(
    () => new Promise((resolve) => {
      opened = resolve;
    }),
  );
  const owner = new NativeDesktopCapture({ onUserStopped });
  owners.push(owner);
  const pending = owner.frame('kde:DP-1', true);
  await vi.waitFor(() => expect(h.openKdeStream).toHaveBeenCalled());
  expect(h.openKdeStream).toHaveBeenCalledWith('kde:DP-1', onUserStopped);
  owner.stop();
  opened({ source: 'portal:40:51', scale: 1, release });
  await expect(pending).resolves.toBeNull();
  expect(release).toHaveBeenCalledOnce();
  expect(h.spawn).not.toHaveBeenCalled();
});

it('notifies onUserStopped and ends GNOME capture on exit code 6 without auto-restart while keeping recovery for ordinary errors', async () => {
  h.gnomeMonitor.mockResolvedValue({
    id: 'eDP-1',
    name: '',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    scale: 2,
    primary: true,
  });
  const firstChild = makeChild();
  const secondChild = makeChild();
  const thirdChild = makeChild();
  h.spawn
    .mockReturnValueOnce(firstChild)
    .mockReturnValueOnce(secondChild)
    .mockReturnValueOnce(thirdChild);

  let sessionActive = true;
  const onUserStopped = vi.fn(() => {
    sessionActive = false;
    owner.stop();
  });
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);

  const frame = { jpeg: 'anBlZw==', cursor: null };
  const initial = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
  firstChild.stdout.write(JSON.stringify(frame) + '\n');
  await expect(initial).resolves.toEqual(frame);

  const stoppedFrame = owner.frame('gnome:eDP-1', true);
  firstChild.emit('exit', 6, null);
  await expect(stoppedFrame).rejects.toThrow('DESKTOP_STOPPED');
  expect(onUserStopped).toHaveBeenCalledOnce();
  expect(sessionActive).toBe(false);
  expect(h.spawn).toHaveBeenCalledTimes(1);

  sessionActive = true;
  const erroredFrame = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  secondChild.emit('exit', 1, null);
  await expect(erroredFrame).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  expect(onUserStopped).toHaveBeenCalledOnce();
  expect(sessionActive).toBe(true);

  const recovered = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(3));
  thirdChild.stdout.write(JSON.stringify(frame) + '\n');
  await expect(recovered).resolves.toEqual(frame);
});

it('notifies onUserStopped for GNOME exit code 6 while idle or after stdin EPIPE, but ignores local stop and non-GNOME exit code 6', async () => {
  h.gnomeMonitor.mockResolvedValue({
    id: 'eDP-1',
    name: '',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    scale: 2,
    primary: true,
  });
  const idleChild = makeChild();
  const epipeChild = makeChild();
  const localStopChild = makeChild();
  const waylandChild = makeChild();
  const waylandRecoveredChild = makeChild();
  h.spawn
    .mockReturnValueOnce(idleChild)
    .mockReturnValueOnce(epipeChild)
    .mockReturnValueOnce(localStopChild)
    .mockReturnValueOnce(waylandChild)
    .mockReturnValueOnce(waylandRecoveredChild);

  const onUserStopped = vi.fn();
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);
  const frame = { jpeg: 'anBlZw==', cursor: null };

  const first = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
  idleChild.stdout.write(JSON.stringify(frame) + '\n');
  await expect(first).resolves.toEqual(frame);
  idleChild.emit('exit', 6, null);
  expect(onUserStopped).toHaveBeenCalledTimes(1);

  const second = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  epipeChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await expect(second).resolves.toBeNull();
  epipeChild.emit('exit', 6, null);
  expect(onUserStopped).toHaveBeenCalledTimes(2);

  const third = owner.frame('gnome:eDP-1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(3));
  owner.stop();
  await expect(third).resolves.toBeNull();
  localStopChild.emit('exit', 6, null);
  expect(onUserStopped).toHaveBeenCalledTimes(2);

  const waylandFirst = owner.frame('wayland-portal', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(4));
  waylandChild.emit('exit', 6, null);
  await expect(waylandFirst).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  expect(onUserStopped).toHaveBeenCalledTimes(2);

  const waylandRecovered = owner.frame('wayland-portal', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(5));
  waylandRecoveredChild.stdout.write(JSON.stringify(frame) + '\n');
  await expect(waylandRecovered).resolves.toEqual(frame);
});

it('confirms X11 Composite exclusion through preparePrivacy and fails closed when capture stalls', async () => {
  vi.stubGlobal('process', {
    ...process,
    platform: 'linux',
    env: { ...process.env, DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' },
  });
  const main = { id: 2, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 } };
  const displays = vi.spyOn(screen, 'getAllDisplays').mockReturnValue([main] as never);
  try {
    const { child, owner } = setup();
    owner.setExcludedWindows([41943041]);
    expect(owner.privacyReady).toBe(false);
    const preparing = owner.preparePrivacy('2');
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
    expect(h.spawn).toHaveBeenLastCalledWith(
      '/capture',
      ['cursor-overlay', '1', '80', 'x11:0,0,1280,800', 'exclude:41943041'],
      { stdio: 'pipe' },
    );
    child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
    await expect(preparing).resolves.toBeUndefined();
    expect(owner.privacyReady).toBe(true);
  } finally {
    displays.mockRestore();
  }
});

it('caches mixed-DPI X11 RandR capture display resolution while layout is stable and invalidates on layout change', async () => {
  vi.stubGlobal('process', {
    ...process,
    platform: 'linux',
    env: { ...process.env, DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' },
  });
  h.readOutputs.mockReset();
  let layout = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 960, height: 540 } },
    { id: 2, scaleFactor: 2, bounds: { x: 960, y: 0, width: 1280, height: 800 } },
  ];
  const displays = vi.spyOn(screen, 'getAllDisplays').mockImplementation(() => layout as never);
  try {
    h.readOutputs.mockResolvedValue([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 960, y: 0, width: 2560, height: 1600 } },
    ]);
    await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
      output: 'x11:960,0,2560,1600',
      scale: 2,
    });
    const { child, owner } = setup();
    const first = owner.frame('2', true);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
    child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
    await first;

    for (let i = 0; i < 4; i++) {
      await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
        output: 'x11:960,0,2560,1600',
        scale: 2,
      });
    }
    expect(h.readOutputs).toHaveBeenCalledTimes(1);

    layout = [
      { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { id: 2, scaleFactor: 2, bounds: { x: 1920, y: 0, width: 1280, height: 800 } },
    ];
    h.readOutputs.mockResolvedValue([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 1920, y: 0, width: 2560, height: 1600 } },
    ]);
    await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
      output: 'x11:1920,0,2560,1600',
      scale: 2,
    });
    await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
      output: 'x11:1920,0,2560,1600',
      scale: 2,
    });
    expect(h.readOutputs).toHaveBeenCalledTimes(2);
  } finally {
    displays.mockRestore();
  }
});

it('does not cache transient RandR read failures so NativeDesktopCapture recovers on the next frame, while caching definitive unsupported layouts until layout changes', async () => {
  vi.stubGlobal('process', {
    ...process,
    platform: 'linux',
    env: { ...process.env, DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' },
  });
  clearX11CaptureDisplayCache();
  h.readOutputs.mockReset();
  let layout = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 960, height: 540 } },
    { id: 2, scaleFactor: 2, bounds: { x: 960, y: 0, width: 1280, height: 800 } },
  ];
  const validOutputs = [
    { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
    { name: 'DP-1', primary: true, normal: true, bounds: { x: 960, y: 0, width: 2560, height: 1600 } },
  ];
  const displays = vi.spyOn(screen, 'getAllDisplays').mockImplementation(() => layout as never);
  try {
    h.readOutputs
      .mockRejectedValueOnce(new Error('xrandr timeout'))
      .mockResolvedValueOnce(validOutputs);
    const { child, owner } = setup();
    await expect(owner.frame('2', true)).resolves.toBeNull();
    expect(h.spawn).not.toHaveBeenCalled();

    const recovered = owner.frame('2', true);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
    expect(h.spawn).toHaveBeenLastCalledWith(
      '/capture',
      ['cursor-overlay', '2', '80', 'x11:960,0,2560,1600'],
      { stdio: 'pipe' },
    );
    const frame = { jpeg: 'anBlZw==', cursor: null };
    child.stdout.write(JSON.stringify(frame) + '\n');
    await expect(recovered).resolves.toEqual(frame);
    expect(h.readOutputs).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 3; i++) {
      await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
        output: 'x11:960,0,2560,1600',
        scale: 2,
      });
    }
    expect(h.readOutputs).toHaveBeenCalledTimes(2);
    owner.stop();

    h.readOutputs.mockReset();
    h.readOutputs
      .mockRejectedValueOnce(new Error('xrandr busy'))
      .mockResolvedValueOnce(validOutputs);
    await expect(resolveX11CaptureDisplay('2')).resolves.toBeNull();
    await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
      output: 'x11:960,0,2560,1600',
      scale: 2,
    });
    await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
      output: 'x11:960,0,2560,1600',
      scale: 2,
    });
    expect(h.readOutputs).toHaveBeenCalledTimes(2);

    clearX11CaptureDisplayCache();
    h.readOutputs.mockReset();
    h.readOutputs.mockResolvedValue([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 960, y: 0, width: 1920, height: 1080 } },
    ]);
    for (let i = 0; i < 4; i++) {
      await expect(resolveX11CaptureDisplay('2')).resolves.toBeNull();
    }
    expect(h.readOutputs).toHaveBeenCalledTimes(1);

    layout = [
      { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { id: 2, scaleFactor: 2, bounds: { x: 1920, y: 0, width: 1280, height: 800 } },
    ];
    h.readOutputs.mockResolvedValue([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 1920, y: 0, width: 2560, height: 1600 } },
    ]);
    await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
      output: 'x11:1920,0,2560,1600',
      scale: 2,
    });
    expect(h.readOutputs).toHaveBeenCalledTimes(2);
  } finally {
    clearX11CaptureDisplayCache();
    displays.mockRestore();
  }
});
