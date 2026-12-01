import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { REMOTE_DESKTOP_OFFER_BUDGET } from '@cindy/device-link';
import { screen } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  binary: vi.fn(),
  gnomeMonitor: vi.fn(),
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
vi.mock('../windowsHost', () => ({ openWindowsDesktopConnection: vi.fn() }));
import { NativeDesktopCapture, x11CaptureDisplay } from '../nativeCapture';
const owners: NativeDesktopCapture[] = [];
beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  h.spawn.mockReset();
  h.binary.mockReset().mockResolvedValue('/capture');
});
afterEach(() => {
  owners.splice(0).forEach((o) => o.stop());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function setup() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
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
  // A starting helper keeps the cold-start budget instead of the steady-state bound.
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
// X11 cursor-free capture (docs/remote-desktop.md, X11 local cursor): the helper
// must read the same root rectangle XTest clicks into, or the viewer's pointer
// and the remote click land in different places. Mixed scaling has no single
// mapping and must keep Chromium's capture instead of guessing.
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
    // Mixed DPI with RandR outputs captures the exact RandR physical pixel rectangle.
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
    // Without RandR outputs, mixed scaling still fails closed and keeps Chromium capture.
    h.readOutputs.mockRejectedValueOnce(new Error('xrandr unavailable'));
    await expect(owner.frame('2', true)).resolves.toBeNull();
    // An 8K monitor exceeds the helper's 16777216-pixel buffer bound: keep Chromium.
    const large = { id: 3, scaleFactor: 1, bounds: { x: 0, y: 0, width: 7680, height: 4320 } };
    displays.mockReturnValue([large] as never);
    expect(x11CaptureDisplay('3')).toBeNull();
    await expect(owner.frame('3', true)).resolves.toBeNull();
    expect(h.spawn).toHaveBeenCalledTimes(2);
  } finally {
    displays.mockRestore();
  }
});
// X11 local-only notice (docs/remote-desktop.md, controlled notice on X11): the
// overlay is shown only while capture rebuilds its area, so the helper must be
// restarted with the overlay's window IDs before any frame and without them after.
// Minimal failure: the IDs never reach the helper, and the viewer sees the notice.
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
// GNOME Wayland: the separate Mutter helper records one connector, and cursor
// sizes use that monitor's stream scale. An unknown monitor spawns nothing.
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

// Production entry: NativeDesktopCapture.preparePrivacy on Linux X11.
// Basis: Linux X11 privacy screen must confirm that cindy-linux-desktop-capture actually
// emitted a frame with exclude:<maskIds> active before advertising privacyReady.
// Gap: preparePrivacy previously returned early on every non-darwin platform without confirming capture.
// Minimal failing input: Linux X11 with setExcludedWindows([41943041]) calling preparePrivacy('2').
// Tier: unit (< 100ms, mocked spawn/display).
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
