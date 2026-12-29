import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { REMOTE_DESKTOP_OFFER_BUDGET } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(), gpu: false, open: vi.fn(), close: vi.fn(), gpuFrame: vi.fn(),
}));
vi.mock('../macGpuCapture', () => ({
  macGpuCaptureEnabled: () => h.gpu,
  MacGpuCapture: class {
    constructor(readonly options: unknown) { h.open(options); }
    async frame() { return h.gpuFrame(); }
    stop() { h.close(); }
  },
}));
vi.mock('node:child_process', () => ({ spawn: h.spawn, execFile: h.execFile }));
vi.mock('electron', () => ({
  app: { isPackaged: true },
  nativeImage: {},
  screen: { getAllDisplays: () => [{ id: 1, scaleFactor: 2 }] },
}));
vi.mock('../windowsHost', () => ({ openWindowsDesktopConnection: vi.fn() }));
import { NativeDesktopCapture, macCaptureServicesReady, photographMacWindow } from '../nativeCapture';
import { MacCaptureReply } from '../macCaptureReply';

const owners: NativeDesktopCapture[] = [];
const children: EventEmitter[] = [];
beforeEach(() => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'darwin', configurable: true },
      resourcesPath: { value: '/res', configurable: true },
    }),
  );
  h.spawn.mockReset();
  h.execFile.mockReset();
  h.gpu = false;
  h.open.mockReset();
  h.close.mockReset();
  h.gpuFrame.mockReset().mockResolvedValue({ textureId: 'test', width: 1920, height: 1080 });
});
afterEach(() => {
  owners.splice(0).forEach((o) => o.stop());
  children.splice(0).forEach((child) => child.emit('exit', 0, null));
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function makeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  children.push(child);
  return child;
}
function setup(encodeOnRequest = false) {
  const child = makeChild();
  h.spawn.mockReturnValue(child);
  const owner = new NativeDesktopCapture({ encodeOnRequest });
  owners.push(owner);
  return { child, owner };
}

it('closes an idle Mac GPU stream and resumes once with the same exclusions', async () => {
  vi.useFakeTimers();
  h.gpu = true;
  const { owner } = setup();
  owner.setExcludedWindows([12, 15]);
  const texture = { target: {} as Electron.WebContents, current: () => true };
  const read = () => owner.frame('1', false, undefined, { unchanged: true, keyframe: true, texture });
  await expect(read()).resolves.toHaveProperty('textureId');
  expect(owner.privacyReady).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  await read();
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1050);
  expect(h.close).toHaveBeenCalledOnce();
  expect(owner.privacyReady).toBe(false);
  await expect(read()).resolves.toHaveProperty('textureId');
  expect(h.open).toHaveBeenCalledTimes(2);
  expect(h.open).toHaveBeenLastCalledWith(expect.objectContaining({ excluded: [12, 15] }));
  expect(owner.privacyReady).toBe(true);
  owner.stop();
  await vi.advanceTimersByTimeAsync(6000);
  expect(h.close).toHaveBeenCalledTimes(2);
});

it('bounds and shares the Mac audio service probe and retries after a stalled service recovers', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  h.execFile
    .mockImplementationOnce((_file, _args, _opts, done) => done(new Error('timed out')))
    .mockImplementationOnce((_file, _args, _opts, done) => done(null, ''));
  const first = macCaptureServicesReady();
  expect(macCaptureServicesReady()).toBe(first);
  await expect(first).resolves.toBe(false);
  expect(h.execFile).toHaveBeenCalledWith(
    expect.stringContaining('cindy-macos-desktop-capture'),
    ['--check-coreaudio'],
    { timeout: 1200, killSignal: 'SIGKILL' },
    expect.any(Function),
  );
  await expect(macCaptureServicesReady()).resolves.toBe(false);
  expect(h.execFile).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(5001);
  await expect(macCaptureServicesReady()).resolves.toBe(true);
  expect(h.execFile).toHaveBeenCalledTimes(2);
});

it.each([
  ['auto', 60, ['60', '0.8', '2560', '1500000']],
  ['saver', 60, ['60', '0.65', '0', '1000000']],
  ['hd', 30, ['30', '0.9', '3840', '3000000']],
] as const)('passes the %s tier capture budget to the macOS helper', async (quality, fps, args) => {
  const { owner } = setup();
  void owner.frame('1', true, { fps, quality, audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn.mock.calls[0][1]).toEqual(['1', 'cursor-overlay', ...args]);
});

it('opts local recording into demand encoding without changing replies or cancellation', async () => {
  const { child, owner } = setup(true);
  const settings = { fps: 30, quality: 'hd', audio: false } as const;
  const frame = { jpeg: 'anBlZw==', cursor: null };
  const first = owner.frame('1', true, settings);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn.mock.calls[0][1]).toEqual([
    '1',
    'cursor-overlay-demand',
    '30',
    '0.9',
    '3840',
    '3000000',
  ]);
  child.stdout.write(JSON.stringify(frame) + '\n');
  await expect(first).resolves.toEqual(frame);
  const pending = owner.frame('1', true, settings);
  owner.stop();
  await expect(pending).resolves.toBeNull();
  child.stdout.write(JSON.stringify(frame) + '\n');
  expect(child.stdin.writableEnded).toBe(true);
  expect(child.kill).not.toHaveBeenCalled();
});

it('accepts frames up to the tier budget and stops capture beyond it', async () => {
  const frame = { jpeg: 'a'.repeat(2_666_668), cursor: null };
  const hd = setup();
  const accepted = hd.owner.frame('1', true, { fps: 30, quality: 'hd', audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  hd.child.stdout.write(JSON.stringify(frame) + '\n');
  await expect(accepted).resolves.toEqual(frame);

  const auto = setup();
  const rejected = auto.owner.frame('1', true, { fps: 30, quality: 'auto', audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  auto.child.stdout.write(JSON.stringify(frame) + '\n');
  await vi.waitFor(() => expect(auto.child.stdin.writableEnded).toBe(true));
  auto.owner.stop();
  await expect(rejected).resolves.toBeNull();
});

it('waits out a slow helper start but bounds later frames to the steady-state wait', async () => {
  vi.useFakeTimers();
  const { child, owner } = setup();
  const settings = { fps: 30, quality: 'auto', audio: false } as const;
  const frame = { jpeg: 'abcd', cursor: null };
  const first = owner.frame('1', true, settings);
  await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs - 1000);
  expect(child.kill).not.toHaveBeenCalled();
  child.stdout.write(JSON.stringify(frame) + '\n');
  await expect(first).resolves.toEqual(frame);

  const next = owner.frame('1', true, settings);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(next).resolves.toBeNull();
  expect(child.stdin.writableEnded).toBe(true);
  expect(child.kill).not.toHaveBeenCalled();
  expect(h.spawn).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'drains capture shutdown before forcing an unresponsive helper (%s)',
  async (unresponsive) => {
    vi.useFakeTimers();
    const { child, owner } = setup();
    const pending = owner.frame('1', true);
    await vi.advanceTimersByTimeAsync(0);

    owner.stop();
    await expect(pending).resolves.toBeNull();
    expect(child.stdin.writableEnded).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();

    if (!unresponsive) child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(60_000);
    if (unresponsive) expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    else expect(child.kill).not.toHaveBeenCalled();
    child.emit('exit', 0, null);
  },
);

it('finishes a one-shot window photo before gracefully releasing its stream', async () => {
  vi.useFakeTimers();
  const { child } = setup();
  const photo = photographMacWindow('1', 4242);
  await vi.advanceTimersByTimeAsync(0);
  child.stdout.write(JSON.stringify({ jpeg: 'YWJj' }) + '\n');
  await expect(photo).resolves.toEqual(Buffer.from('abc'));
  expect(child.stdin.writableEnded).toBe(true);
  expect(child.kill).not.toHaveBeenCalled();
  child.emit('exit', 0, null);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(child.kill).not.toHaveBeenCalled();
});

it('captures only the 代输入 window, never the display, and returns to the display after', async () => {
  const { child: firstChild, owner } = setup();
  owner.setExcludedWindows([7, 8]);
  owner.setWindow(4242);
  await expect(owner.frame('1', false)).resolves.toBeNull();
  expect(h.spawn).not.toHaveBeenCalled();
  void owner.frame('1', true, { fps: 30, quality: 'auto', audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn.mock.calls[0][1].at(-1)).toBe('window:4242');
  owner.setWindow(null);
  h.spawn.mockReturnValue(makeChild());
  void owner.frame('1', true, { fps: 30, quality: 'auto', audio: false });
  await Promise.resolve();
  expect(h.spawn).toHaveBeenCalledOnce();
  firstChild.emit('exit', 0, null);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  expect(h.spawn.mock.calls[1][1].at(-1)).toBe('7,8');
});

it('negotiates binary video locally and preserves text screenshots and cached keyframes', async () => {
  const { child, owner } = setup(true);
  const settings = { fps: 60, quality: 'auto', audio: false } as const;
  const read = (keyframe = false) =>
    owner.frame('1', true, settings, { unchanged: true, keyframe });
  const first = read(true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(child.stdin.read()?.toString()).toBe('f');
  child.stdout.write('{"binary":true,"jpeg":"anBlZw==","cursor":null}\n');
  await expect(first).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });
  const jpegBytes = new Uint8Array([255, 216, 10, 0, 128, 10, 255, 217]);
  const next = read();
  expect(child.stdin.read()?.toString()).toBe('b');
  const packet = Buffer.concat([
    Buffer.from('{"bytes":8,"change":0.25,"cursor":null,"pacedFps":60}\n'),
    jpegBytes,
  ]);
  for (const byte of packet) child.stdout.write(Buffer.from([byte]));
  await expect(next).resolves.toEqual({ jpegBytes, cursor: null, change: 0.25, pacedFps: 60 });
  const same = read();
  child.stdout.write('{"same":true}\n');
  await expect(same).resolves.toEqual({ unchanged: true, cursor: null });
  const keyframe = read(true);
  child.stdout.write('{"same":true}\n');
  await expect(keyframe).resolves.toEqual({ jpegBytes, cursor: null });
  const screenshot = owner.frame('1', true, settings);
  expect(child.stdin.read()?.toString()).toBe('bbf');
  child.stdout.write('{"same":true}\n');
  await expect(screenshot).resolves.toEqual({
    jpeg: Buffer.from(jpegBytes).toString('base64'),
    cursor: null,
  });
  const pending = read();
  child.stdout.write('{"bytes":8,"cursor":null}\n');
  child.stdout.write(jpegBytes.subarray(0, 3));
  owner.stop();
  await expect(pending).resolves.toBeNull();
  const replacement = makeChild();
  h.spawn.mockReturnValue(replacement);
  const restarted = read();
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  expect(replacement.stdin.read()?.toString()).toBe('f');
  replacement.stdout.write('{"jpeg":"YWJj","cursor":null}\n');
  await expect(restarted).resolves.toEqual({ jpeg: 'YWJj', cursor: null });
  const legacy = read();
  expect(replacement.stdin.read()?.toString()).toBe('f');
  replacement.stdout.write('{"same":true}\n');
  await expect(legacy).resolves.toEqual({ unchanged: true, cursor: null });
});

it('reads coalesced binary frames and rejects invalid or unbounded macOS replies', () => {
  const jpeg = Buffer.from([255, 216, 10, 255, 217]);
  const frame = Buffer.concat([Buffer.from('{"bytes":5,"cursor":null}\n'), jpeg]);
  for (let i = 0; i < frame.length; i++) {
    const reader = new MacCaptureReply(5);
    expect(reader.push(frame.subarray(0, i))).toBeUndefined();
    const decoded = reader.push(frame.subarray(i));
    expect(decoded?.jpeg).toEqual(new Uint8Array(jpeg));
    expect((decoded?.jpeg as Uint8Array).buffer.byteLength).toBe(5);
  }
  for (const packet of [
    Buffer.alloc(166_665, 32),
    Buffer.from('{"bytes":0}\n'),
    Buffer.from('{"bytes":4.5}\n'),
    Buffer.from('{"bytes":6}\n'),
    Buffer.from('{"bytes":5,"same":true}\n'),
    Buffer.from('{"same":true}\na'),
    Buffer.from('{"bytes":5}\nabcde'),
    Buffer.concat([frame, Buffer.from('x')]),
  ]) {
    expect(() => new MacCaptureReply(5).push(packet)).toThrow('INVALID_CURSOR_FRAME');
  }
});

it('answers unchanged pictures without resending them to the caller that drew them', async () => {
  const { child, owner } = setup(true);
  const settings = { fps: 30, quality: 'auto', audio: false } as const;
  const pointer = {
    visible: true,
    x: 0.5,
    y: 0.5,
    width: 16,
    height: 16,
    hotX: 0,
    hotY: 0,
    png: 'iVBORw0KGgo=',
    shape: 'default',
  };
  const reply = async <T>(read: Promise<T>, line: object, chunks = 1) => {
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
    const text = JSON.stringify(line) + '\n';
    const size = Math.ceil(text.length / chunks);
    for (let i = 0; i < text.length; i += size) child.stdout.write(text.slice(i, i + size));
    return read;
  };
  const aware = (keyframe = false) =>
    owner.frame('1', true, settings, { unchanged: true, keyframe });
  await expect(
    reply(aware(true), { jpeg: 'anBlZw==', change: 1, cursor: null }, 3),
  ).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null, change: 1 });
  await expect(reply(aware(), { same: true, cursor: pointer })).resolves.toEqual({
    unchanged: true,
    cursor: pointer,
  });
  await expect(reply(aware(), { same: true })).resolves.toEqual({
    unchanged: true,
    cursor: pointer,
  });
  await expect(reply(aware(true), { same: true, cursor: null })).resolves.toEqual({
    jpeg: 'anBlZw==',
    cursor: null,
  });
  await expect(
    reply(owner.frame('1', true, settings), { same: true, cursor: null }),
  ).resolves.toEqual({
    jpeg: 'anBlZw==',
    cursor: null,
  });
  await expect(
    reply(owner.frame('1', true, settings), { jpeg: 'bmV3', change: 0.5, cursor: null }),
  ).resolves.toEqual({ jpeg: 'bmV3', cursor: null });
  await expect(reply(aware(), { same: true, cursor: null })).resolves.toEqual({
    jpeg: 'bmV3',
    cursor: null,
  });
  await expect(reply(aware(), { jpeg: 'bGFzdA==', change: 0.01, cursor: null })).resolves.toEqual({
    jpeg: 'bGFzdA==',
    cursor: null,
    change: 0.01,
  });
  expect(h.spawn).toHaveBeenCalledOnce();
  owner.stop();
  const fresh = setup(true);
  h.spawn.mockClear().mockReturnValue(fresh.child);
  const broken = fresh.owner.frame('1', true, settings, { unchanged: true });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  fresh.child.stdout.write(JSON.stringify({ same: true, cursor: null }) + '\n');
  await expect(broken).resolves.toBeNull();
  expect(fresh.child.stdin.writableEnded).toBe(true);
});

it('pauses restarts after a failed helper and after an unlock request', async () => {
  vi.useFakeTimers();
  const { child, owner } = setup(true);
  const settings = { fps: 30, quality: 'auto', audio: false } as const;
  const first = owner.frame('1', true, settings);
  await vi.advanceTimersByTimeAsync(0);
  child.emit('exit', 5, null);
  await expect(first).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  h.spawn.mockReturnValue(makeChild());
  await expect(owner.frame('1', true, settings, { unchanged: true })).resolves.toBeNull();
  expect(h.spawn).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(250);
  void owner.frame('1', true, settings).catch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spawn).toHaveBeenCalledTimes(2);
  h.spawn.mock.results[1].value.emit('exit', 0, null);
  const next = makeChild();
  h.spawn.mockReturnValue(next);
  void owner.frame('1', true, settings).catch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spawn).toHaveBeenCalledTimes(3);
  owner.stop();
  const unlocked = makeChild();
  h.spawn.mockReturnValue(unlocked);
  owner.deferRestart(750);
  const resumed = owner.frame('1', true, settings, { unchanged: true, keyframe: true });
  await vi.advanceTimersByTimeAsync(749);
  expect(h.spawn).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.spawn).toHaveBeenCalledTimes(4);
  unlocked.stdout.write('{"jpeg":"anBlZw==","cursor":null}\n');
  await expect(resumed).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });
});

it('deduplicates excluded window IDs and preserves HD 60fps settings in non-overlay macOS capture', async () => {
  const { child, owner } = setup(true);
  const hd60 = { fps: 60, quality: 'hd', audio: false } as const;
  owner.setExcludedWindows([7, 0, -1, 8, 7, Number.NaN, 0x1_0000_0000]);
  const preparing = owner.preparePrivacy('1', hd60, false);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn.mock.calls[0][1]).toEqual([
    '1',
    'video-demand',
    '60',
    '0.9',
    '3840',
    '3000000',
    '7,8',
  ]);
  const largeHdJpeg = 'a'.repeat(500_000);
  child.stdout.write(JSON.stringify({ jpeg: largeHdJpeg, change: 1, cursor: null }) + '\n');
  await expect(preparing).resolves.toBeUndefined();
  expect(owner.privacyReady).toBe(true);

  const keyframe = owner.frame('1', false, hd60, { unchanged: true, keyframe: true });
  child.stdout.write(JSON.stringify({ same: true }) + '\n');
  await expect(keyframe).resolves.toEqual({ jpeg: largeHdJpeg, cursor: null });

  const unchanged = owner.frame('1', false, hd60, { unchanged: true, keyframe: false });
  child.stdout.write(JSON.stringify({ same: true }) + '\n');
  await expect(unchanged).resolves.toEqual({ unchanged: true, cursor: null });

  const relayFrame = owner.frame('1', false, hd60);
  child.stdout.write(JSON.stringify({ same: true }) + '\n');
  await expect(relayFrame).resolves.toBe(largeHdJpeg);
  expect(h.spawn).toHaveBeenCalledOnce();

  const saver30Child = makeChild();
  h.spawn.mockReturnValue(saver30Child);
  const switched = owner.frame('1', false, { fps: 30, quality: 'saver', audio: false });
  await Promise.resolve();
  expect(h.spawn).toHaveBeenCalledOnce();
  child.emit('exit', 0, null);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  expect(h.spawn.mock.calls[1][1]).toEqual([
    '1',
    'video-demand',
    '30',
    '0.65',
    '0',
    '1000000',
    '7,8',
  ]);
  saver30Child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', change: 1, cursor: null }) + '\n');
  await expect(switched).resolves.toBe('anBlZw==');
});

it('force-kills a hung macOS ScreenCaptureKit helper after drain timeout before spawning its replacement', async () => {
  vi.useFakeTimers();
  const { child: firstChild, owner } = setup(true);
  owner.setExcludedWindows([7]);
  const first = owner.frame('1', true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spawn).toHaveBeenCalledOnce();
  firstChild.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(first).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  const secondChild = makeChild();
  h.spawn.mockReturnValue(secondChild);
  owner.setExcludedWindows([8]);
  const second = owner.frame('1', true);
  await vi.advanceTimersByTimeAsync(2499);
  expect(firstChild.kill).not.toHaveBeenCalled();
  expect(h.spawn).toHaveBeenCalledOnce();

  firstChild.kill.mockImplementation(() => {
    queueMicrotask(() => firstChild.emit('exit', null, 'SIGKILL'));
    return true;
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(firstChild.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(h.spawn).toHaveBeenCalledTimes(2);
  secondChild.stdout.write(JSON.stringify({ jpeg: 'bmV3', cursor: null }) + '\n');
  await expect(second).resolves.toEqual({ jpeg: 'bmV3', cursor: null });
});

it('does not spawn a replacement helper while a force-killed helper has not confirmed exit', async () => {
  vi.useFakeTimers();
  const { child: firstChild, owner } = setup(true);
  owner.setExcludedWindows([7]);
  const first = owner.frame('1', true);
  await vi.advanceTimersByTimeAsync(0);
  firstChild.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(first).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  const secondChild = makeChild();
  h.spawn.mockReturnValue(secondChild);
  owner.setExcludedWindows([8]);
  const second = owner.frame('1', true).then(
    () => 'resolved',
    (error: Error) => error.message,
  );
  await vi.advanceTimersByTimeAsync(2500);
  expect(firstChild.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  await vi.advanceTimersByTimeAsync(1500);
  expect(h.spawn).toHaveBeenCalledOnce();
  await expect(second).resolves.toBe('DESKTOP_CAPTURE_DRAIN_TIMEOUT');
});

it('reuses the active macOS ScreenCaptureKit helper for window photos without colliding with display frames', async () => {
  vi.useFakeTimers();
  const { child, owner } = setup(true);
  const autoSettings = { fps: 30, quality: 'auto', audio: false } as const;
  owner.setExcludedWindows([7]);
  let written = '';
  child.stdin.on('data', (chunk: Buffer) => {
    written += chunk.toString('ascii');
  });

  const warm = owner.frame('1', true, autoSettings);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spawn).toHaveBeenCalledOnce();
  child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(warm).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  const photo = photographMacWindow('1', 4242);
  const nextFrame = owner.frame('1', true, autoSettings);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spawn).toHaveBeenCalledOnce();
  const match = written.match(/w (\d+) 4242\n/);
  expect(match).not.toBeNull();
  const reqId = Number(match![1]);

  const bigPhotoBase64 = 'A'.repeat(2_200_000);
  child.stdout.write(
    `${JSON.stringify({ photo: reqId, jpeg: bigPhotoBase64 })}\n${JSON.stringify({ jpeg: 'bmV3', cursor: null })}\n`,
  );
  const expectedPhoto = Buffer.from(bigPhotoBase64, 'base64');
  expect((await photo)?.equals(expectedPhoto)).toBe(true);
  await expect(nextFrame).resolves.toEqual({ jpeg: 'bmV3', cursor: null });
  expect(child.stdin.writableEnded).toBe(false);

  const timedOut = photographMacWindow('1', 4343);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(timedOut).resolves.toBeNull();
  const lateMatch = written.match(/w (\d+) 4343\n/);
  expect(lateMatch).not.toBeNull();
  const lateId = Number(lateMatch![1]);
  child.stdout.write(`{"photo":${lateId},"jpeg":"${'B'.repeat(1_200_000)}`);
  child.stdout.write(`${'B'.repeat(1_200_000)}"}\n`);
  expect(child.stdin.writableEnded).toBe(false);

  const afterLate = owner.frame('1', true, autoSettings);
  child.stdout.write(JSON.stringify({ jpeg: 'b2s=', cursor: null }) + '\n');
  await expect(afterLate).resolves.toEqual({ jpeg: 'b2s=', cursor: null });
});

it.each(['photo-first', 'frame-first'])('separates inline window photos from split binary frames (%s)', async (order) => {
  vi.useFakeTimers();
  const { child, owner } = setup(true);
  owner.setExcludedWindows([7]);
  const settings = { fps: 30, quality: 'auto', audio: false } as const;
  const read = () => owner.frame('1', true, settings, { unchanged: true });
  const first = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(child.stdin.read()?.toString()).toBe('f');
  child.stdout.write('{"binary":true,"jpeg":"anBlZw==","cursor":null}\n');
  await expect(first).resolves.toMatchObject({ jpeg: 'anBlZw==' });

  const next = read();
  expect(child.stdin.read()?.toString()).toBe('b');
  const photo = photographMacWindow('1', 4242);
  await vi.advanceTimersByTimeAsync(0);
  const request = child.stdin.read()?.toString().match(/^w (\d+) 4242\n$/);
  expect(request).not.toBeNull();
  const shot = Buffer.from(JSON.stringify({ photo: Number(request[1]), jpeg: 'YWJj' }) + '\n');
  const jpeg = Buffer.from([255, 216, 10, 0, 128, 10, 255, 217]);
  const header = Buffer.from('{"bytes":8,"cursor":null}\n');
  if (order === 'photo-first') {
    child.stdout.write(shot.subarray(0, 4));
    child.stdout.write(Buffer.concat([shot.subarray(4), header, jpeg.subarray(0, 3)]));
    child.stdout.write(jpeg.subarray(3));
  } else {
    child.stdout.write(Buffer.concat([header, jpeg.subarray(0, 3)]));
    child.stdout.write(Buffer.concat([jpeg.subarray(3), shot]));
  }
  await expect(photo).resolves.toEqual(Buffer.from('abc'));
  await expect(next).resolves.toEqual({ jpegBytes: new Uint8Array(jpeg), cursor: null });
  const same = read();
  child.stdout.write('{"same":true}\n');
  await expect(same).resolves.toEqual({ unchanged: true, cursor: null });
  expect(h.spawn).toHaveBeenCalledOnce();
});

it('falls back to a drained standalone photo helper when the active ScreenCaptureKit helper stops mid-photo', async () => {
  const { child: activeChild, owner } = setup(true);
  owner.setExcludedWindows([7]);
  const warm = owner.frame('1', true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  activeChild.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(warm).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  const fallbackChild = makeChild();
  h.spawn.mockReturnValue(fallbackChild);
  const photo = photographMacWindow('1', 5151);
  await Promise.resolve();
  expect(h.spawn).toHaveBeenCalledOnce();

  owner.stop();
  await Promise.resolve();
  expect(h.spawn).toHaveBeenCalledOnce();

  activeChild.emit('exit', 0, null);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  expect(h.spawn.mock.calls[1][1].at(-1)).toBe('window:5151');
  fallbackChild.stdout.write(JSON.stringify({ jpeg: 'YWJj' }) + '\n');
  await expect(photo).resolves.toEqual(Buffer.from('abc'));
  fallbackChild.emit('exit', 0, null);
});

it('serializes standalone window photos with each other and with preparePrivacy', async () => {
  const firstChild = makeChild();
  const secondChild = makeChild();
  const privacyChild = makeChild();
  h.spawn
    .mockReturnValueOnce(firstChild)
    .mockReturnValueOnce(secondChild)
    .mockReturnValueOnce(privacyChild);
  const owner = new NativeDesktopCapture({ encodeOnRequest: true });
  owners.push(owner);
  owner.setExcludedWindows([77]);

  const photo1 = photographMacWindow('1', 101);
  const photo2 = photographMacWindow('1', 102);
  const privacy = owner.preparePrivacy('1', { fps: 30, quality: 'auto', audio: false }, true);

  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  expect(h.spawn.mock.calls[0][1].at(-1)).toBe('window:101');

  firstChild.stdout.write(JSON.stringify({ jpeg: 'YWJj' }) + '\n');
  await expect(photo1).resolves.toEqual(Buffer.from('abc'));
  await Promise.resolve();
  expect(h.spawn).toHaveBeenCalledOnce();

  firstChild.emit('exit', 0, null);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  expect(h.spawn.mock.calls[1][1].at(-1)).toBe('window:102');
  secondChild.stdout.write(JSON.stringify({ jpeg: 'ZGVm' }) + '\n');
  await expect(photo2).resolves.toEqual(Buffer.from('def'));
  expect(h.spawn).toHaveBeenCalledTimes(2);

  secondChild.emit('exit', 0, null);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(3));
  expect(h.spawn.mock.calls[2][1].at(-1)).toBe('77');
  privacyChild.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(privacy).resolves.toBeUndefined();
  expect(owner.privacyReady).toBe(true);
});

it('retries preparePrivacy once on transient macOS exit code 5 but not on permission error or external stop', async () => {
  vi.useFakeTimers();
  const firstChild = makeChild();
  const secondChild = makeChild();
  h.spawn.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
  const owner = new NativeDesktopCapture({ encodeOnRequest: true });
  owners.push(owner);
  owner.setExcludedWindows([9]);

  const retried = owner.preparePrivacy('1', { fps: 30, quality: 'auto', audio: false }, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spawn).toHaveBeenCalledOnce();
  firstChild.emit('exit', 5, null);
  await vi.advanceTimersByTimeAsync(249);
  expect(h.spawn).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.spawn).toHaveBeenCalledTimes(2);
  secondChild.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(retried).resolves.toBeUndefined();
  expect(owner.privacyReady).toBe(true);
  owner.stop();
  secondChild.emit('exit', 0, null);

  h.spawn.mockReset();
  const deniedChild = makeChild();
  h.spawn.mockReturnValueOnce(deniedChild);
  const denied = owner.preparePrivacy('1', { fps: 30, quality: 'auto', audio: false }, true);
  const deniedAssert = expect(denied).rejects.toThrow('DESKTOP_SCREEN_PERMISSION_REQUIRED');
  await vi.advanceTimersByTimeAsync(0);
  deniedChild.emit('exit', 3, null);
  await deniedAssert;
  expect(h.spawn).toHaveBeenCalledOnce();

  h.spawn.mockReset();
  const stoppedChild = makeChild();
  h.spawn.mockReturnValueOnce(stoppedChild);
  const cancelled = owner.preparePrivacy('1', { fps: 30, quality: 'auto', audio: false }, true);
  const cancelledAssert = expect(cancelled).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  await vi.advanceTimersByTimeAsync(0);
  owner.stop();
  stoppedChild.emit('exit', 5, null);
  await cancelledAssert;
  expect(h.spawn).toHaveBeenCalledOnce();
});

it('notifies onUserStopped on macOS capture exit code 6 without backoff and can capture again on a new session', async () => {
  const firstChild = makeChild();
  const secondChild = makeChild();
  h.spawn.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
  const onUserStopped = vi.fn();
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);

  const first = owner.frame('1', false, { fps: 30, quality: 'auto', audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  firstChild.emit('exit', 6, null);
  await expect(first).rejects.toThrow('DESKTOP_STOPPED');
  expect(onUserStopped).toHaveBeenCalledOnce();

  const second = owner.frame('1', false, { fps: 30, quality: 'auto', audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
  secondChild.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(second).resolves.toBe('anBlZw==');
});

it('notifies onUserStopped on Mac GPU DESKTOP_STOPPED without falling back to JPEG and allows GPU capture again', async () => {
  h.gpu = true;
  h.gpuFrame
    .mockRejectedValueOnce(new Error('DESKTOP_STOPPED'))
    .mockResolvedValueOnce({ textureId: 'restarted', width: 1920, height: 1080 });
  const onUserStopped = vi.fn();
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);
  const texture = {
    target: { isDestroyed: () => false } as never,
    current: () => true,
  };

  await expect(
    owner.frame('1', false, { fps: 30, quality: 'auto', audio: false }, { unchanged: true, texture }),
  ).rejects.toThrow('DESKTOP_STOPPED');
  expect(onUserStopped).toHaveBeenCalledOnce();
  expect(h.spawn).not.toHaveBeenCalled();

  await expect(
    owner.frame('1', false, { fps: 30, quality: 'auto', audio: false }, { unchanged: true, texture }),
  ).resolves.toEqual({ textureId: 'restarted', width: 1920, height: 1080 });
  expect(h.open).toHaveBeenCalledTimes(2);
});

it('recovers Mac GPU capture after transient backlog cooldown and locks fallback after repeated or permanent errors', async () => {
  vi.useFakeTimers();
  h.gpu = true;
  const fallbackA = makeChild();
  const fallbackB = makeChild();
  const fallbackC = makeChild();
  const fallbackD = makeChild();
  const fallbackE = makeChild();
  h.spawn
    .mockReturnValueOnce(fallbackA)
    .mockReturnValueOnce(fallbackB)
    .mockReturnValueOnce(fallbackC)
    .mockReturnValueOnce(fallbackD)
    .mockReturnValueOnce(fallbackE);
  const owner = new NativeDesktopCapture({ encodeOnRequest: true });
  owners.push(owner);
  const texture = { target: {} as Electron.WebContents, current: () => true };
  const read = () => owner.frame('1', false, undefined, { unchanged: true, keyframe: true, texture });

  h.gpuFrame.mockRejectedValueOnce(new Error('DESKTOP_GPU_FRAME_BACKLOG'));
  const firstFallback = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.open).toHaveBeenCalledTimes(1);
  expect(h.spawn).toHaveBeenCalledTimes(1);
  fallbackA.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(firstFallback).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  await vi.advanceTimersByTimeAsync(5000);
  const stillFallback = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.open).toHaveBeenCalledTimes(1);
  fallbackA.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(stillFallback).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  await vi.advanceTimersByTimeAsync(5000);
  const recovered = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.open).toHaveBeenCalledTimes(2);
  await expect(recovered).resolves.toHaveProperty('textureId');

  for (const [attempt, child] of [
    [1, fallbackB],
    [2, fallbackC],
    [3, fallbackD],
  ] as const) {
    h.gpuFrame.mockRejectedValueOnce(new Error('DESKTOP_GPU_TRANSFER_TIMEOUT'));
    const next = read();
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
    await expect(next).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });
    expect(h.open).toHaveBeenCalledTimes(attempt === 1 ? 2 : 2 + attempt - 1);
    if (attempt < 3) await vi.advanceTimersByTimeAsync(10_000);
  }

  await vi.advanceTimersByTimeAsync(20_000);
  const lockedFallback = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.open).toHaveBeenCalledTimes(4);
  fallbackD.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(lockedFallback).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });

  owner.stop();
  h.gpuFrame.mockRejectedValueOnce(new Error('MODULE_NOT_FOUND'));
  const permanentFallback = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.open).toHaveBeenCalledTimes(5);
  fallbackE.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(permanentFallback).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });
  await vi.advanceTimersByTimeAsync(20_000);
  const permanentAgain = read();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.open).toHaveBeenCalledTimes(5);
  fallbackE.stdout.write(JSON.stringify({ jpeg: 'anBlZw==', cursor: null }) + '\n');
  await expect(permanentAgain).resolves.toEqual({ jpeg: 'anBlZw==', cursor: null });
});

it('does not retry preparePrivacy on exit code 6 and notifies onUserStopped', async () => {
  const child = makeChild();
  h.spawn.mockReturnValueOnce(child);
  const onUserStopped = vi.fn();
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);
  owner.setExcludedWindows([9]);

  const privacy = owner.preparePrivacy('1', { fps: 30, quality: 'auto', audio: false }, true);
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  child.emit('exit', 6, null);
  await expect(privacy).rejects.toThrow('DESKTOP_STOPPED');
  expect(onUserStopped).toHaveBeenCalledOnce();
  expect(h.spawn).toHaveBeenCalledOnce();
});

it('still notifies onUserStopped when child stdin EPIPE fires before macOS exit code 6', async () => {
  const child = makeChild();
  h.spawn.mockReturnValueOnce(child);
  const onUserStopped = vi.fn();
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);

  const first = owner.frame('1', false, { fps: 30, quality: 'auto', audio: false });
  await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledOnce());
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await expect(first).resolves.toBeNull();
  child.emit('exit', 6, null);
  expect(onUserStopped).toHaveBeenCalledOnce();
});

it('notifies onUserStopped via Mac GPU push callback while idle and when texture.current turns false mid-read', async () => {
  h.gpu = true;
  const onUserStopped = vi.fn();
  const owner = new NativeDesktopCapture({ encodeOnRequest: true, onUserStopped });
  owners.push(owner);
  let active = true;
  const texture = {
    target: { isDestroyed: () => false } as never,
    current: () => active,
  };

  await expect(
    owner.frame('1', false, { fps: 30, quality: 'auto', audio: false }, { unchanged: true, texture }),
  ).resolves.toEqual({ textureId: 'test', width: 1920, height: 1080 });
  const openedOptions = h.open.mock.calls[0]?.[0] as { onUserStopped?: () => void };
  expect(openedOptions.onUserStopped).toBeTypeOf('function');
  openedOptions.onUserStopped?.();
  openedOptions.onUserStopped?.();
  expect(onUserStopped).toHaveBeenCalledOnce();
  expect(h.close).toHaveBeenCalledOnce();

  h.gpuFrame.mockImplementationOnce(async () => {
    active = false;
    throw new Error('DESKTOP_STOPPED');
  });
  await expect(
    owner.frame('1', false, { fps: 30, quality: 'auto', audio: false }, { unchanged: true, texture }),
  ).rejects.toThrow('DESKTOP_STOPPED');
  expect(onUserStopped).toHaveBeenCalledTimes(2);
  expect(h.spawn).not.toHaveBeenCalled();
});
