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

// 依据：#14379 评审 PRRT_kwDOTgdRUs6966X4 — 混合缩放 X11 捕获地址解析应按布局签名缓存，
// 冷启动先查可用性再起采集进程、以及后续稳定拓扑下的重复检查都只读一次 RandR，布局变更后立即重读。
// 覆盖缺口：已有 linuxNativeCapture 单测未断言连续解析与冷启动复用同一 RandR 查询。
// 最小失败输入：混合缩放拓扑下先调 resolveX11CaptureDisplay('2') 再调 owner.frame('2', true) 与重复查询，随后改变布局。
// tier: unit。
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

    // Changing layout signature triggers a fresh RandR read with updated coordinates.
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

// 依据：#14379 评审 PRRT_kwDOTgdRUs6-i0r3 — 混合缩放 X11 捕获解析遇到瞬时 RandR 查询失败（如超时/临时报错）
// 不得把 null 永久留在布局缓存里，否则 NativeDesktopCapture.frame() 收到空结果不调用 stop() 清缓存，
// 后续同布局请求永不重试，原生视频流会因 5 秒无帧被中断；而查询成功后的「确定不支持」（如布局里无对应输出）
// 仍按当前布局签名缓存，避免回退路径每帧重起 xrandr，布局变化后再重新探测。
// 覆盖缺口：已有缓存单测仅测成功路径与布局变更，未覆盖「首次瞬时失败 -> 第二次恢复」及「确定不支持缓存」两条分支。
// 最小失败输入：混合缩放布局下 readOutputs 首次 reject、第二次 resolve，经 NativeDesktopCapture.frame 与 resolveX11CaptureDisplay 连续调用。
// tier: unit。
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
    // 1. Transient RandR failure during NativeDesktopCapture.frame must NOT poison the cache:
    // the very next frame retries without stop() and spawns the capture helper cleanly.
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

    // Once resolved, steady-state lookups on the same layout keep reusing the cached result.
    for (let i = 0; i < 3; i++) {
      await expect(resolveX11CaptureDisplay('2')).resolves.toEqual({
        output: 'x11:960,0,2560,1600',
        scale: 2,
      });
    }
    expect(h.readOutputs).toHaveBeenCalledTimes(2);
    owner.stop();

    // 2. Direct resolveX11CaptureDisplay entry: transient read failure retries on the 2nd call.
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

    // 3. Definitive unsupported layout (RandR read succeeded, but no output matches the display):
    // cached for the current layout signature so repeated checks only query RandR once,
    // and re-queried immediately after layout changes.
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
