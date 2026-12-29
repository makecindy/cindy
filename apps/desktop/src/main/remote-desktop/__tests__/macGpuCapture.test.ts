import { afterEach, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { MacGpuCapture, macGpuCaptureEnabled } from '../macGpuCapture';

vi.mock('electron', () => ({
  app: { isHardwareAccelerationEnabled: vi.fn(() => true) },
  sharedTexture: { importSharedTexture: vi.fn() },
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn() }) }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function setup(adaptive = false, cursorHelper?: string) {
  const session = {};
  const surface = { owner: {}, handle: Buffer.alloc(8), change: 0.25, width: 1920, height: 1080 };
  const source = {
    open: vi.fn(() => session),
    close: vi.fn(),
    next: vi.fn<() => Promise<typeof surface | null>>().mockResolvedValue(surface),
    release: vi.fn(),
  };
  const released: Array<() => void> = [];
  const imported = { release: vi.fn() };
  const textures = {
    importSharedTexture: vi.fn((options: { allReferencesReleased(): void }) => {
      released.push(options.allReferencesReleased);
      return imported;
    }),
    sendSharedTexture: vi.fn(async () => {}),
  };
  const current = vi.fn(() => true);
  const target = { isDestroyed: vi.fn(() => false), mainFrame: {} } as unknown as Electron.WebContents;
  const owner = new MacGpuCapture({
    target, current, display: '42', excluded: [51, 62], fps: 60, edge: 2560, adaptive, cursorHelper,
  }, source, textures as unknown as Electron.SharedTexture);
  return { current, source, owner, surface, textures, released, imported, session, target };
}

it('waits for native notifications on a still desktop and immediately delivers the next change', async () => {
  vi.useFakeTimers();
  const { owner, released, source, surface, session } = setup(true);
  await owner.frame(true);
  released[0]();
  await vi.advanceTimersByTimeAsync(1100);
  source.next.mockResolvedValueOnce(null);
  expect(await owner.frame(false)).toEqual({ unchanged: true, cursor: null });
  expect(source.next).toHaveBeenLastCalledWith(session, false, 250, true);
  surface.change = 0.001;
  expect(await owner.frame(false)).toHaveProperty('textureId');
  released[1]();
  source.next.mockResolvedValueOnce(null);
  await owner.frame(false);
  expect(source.next).toHaveBeenLastCalledWith(session, false, 17, true);
  await vi.advanceTimersByTimeAsync(1100);
  owner.noteActivity();
  await owner.frame(false);
  expect(source.next).toHaveBeenLastCalledWith(session, false, 17);
  released[2]();
  await vi.advanceTimersByTimeAsync(1100);
  await owner.frame(true);
  expect(source.next).toHaveBeenLastCalledWith(session, true, 17);
  released[3]();
  owner.stop();
});

it('keeps polling an overlay cursor and includes updates received during a still-screen wait', async () => {
  vi.useFakeTimers();
  const stdout = new PassThrough();
  vi.mocked(spawn).mockReturnValueOnce({
    stdin: new PassThrough(), stdout, stderr: new PassThrough(), on: vi.fn(), exitCode: 0,
  } as unknown as ReturnType<typeof spawn>);
  const { owner, released, source, session } = setup(true, 'test-helper');
  await owner.frame(true);
  released[0]();
  stdout.write('\n');
  await vi.advanceTimersByTimeAsync(1100);
  const cursor = {
    visible: true, x: 0.5, y: 0.25, width: 16, height: 16, hotX: 0, hotY: 0, png: 'iVBORw0KGgo=',
  };
  source.next.mockImplementationOnce(async () => {
    stdout.write(JSON.stringify(cursor) + '\n');
    return null;
  });
  expect(await owner.frame(false)).toEqual({ unchanged: true, cursor });
  expect(source.next).toHaveBeenLastCalledWith(session, false, 34, true);
  owner.stop();
});

it('coalesces tiny background updates and delivers their final surface even after the producer goes idle', async () => {
  vi.useFakeTimers();
  const { owner, surface, released, source, textures, session } = setup(true);
  await owner.frame(true);
  released[0]();
  await vi.advanceTimersByTimeAsync(1200);
  surface.change = 0.001;
  expect(await owner.frame(false)).toHaveProperty('textureId');
  released[1]();
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(17);
    expect(await owner.frame(false)).toEqual({ unchanged: true, cursor: null, coalescing: true });
  }
  source.next.mockResolvedValueOnce(null);
  expect(await owner.frame(false)).toEqual({ unchanged: true, cursor: null, coalescing: true });
  expect(textures.sendSharedTexture).toHaveBeenCalledTimes(2);
  expect(source.release).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(17);
  surface.change = 0;
  expect(await owner.frame(false)).toMatchObject({ change: 0.001, textureId: expect.any(String) });
  expect(source.next).toHaveBeenLastCalledWith(session, true, 17, true);
  released[2]();
  source.next.mockResolvedValueOnce(null);
  expect(await owner.frame(false)).toEqual({ unchanged: true, cursor: null });
  expect(source.next).toHaveBeenLastCalledWith(session, false, 17, true);
  owner.stop();
});

it.each(['input', 'keyframe', 'motion', 'manual'])('keeps immediate updates for %s', async (reason) => {
  vi.useFakeTimers();
  const { owner, surface, source, released, session } = setup(reason !== 'manual');
  await owner.frame(true);
  released[0]();
  await vi.advanceTimersByTimeAsync(1200);
  surface.change = 0.001;
  await owner.frame(false);
  released[1]();
  if (reason !== 'manual') {
    await vi.advanceTimersByTimeAsync(17);
    expect(await owner.frame(false)).toMatchObject({ unchanged: true });
  }
  if (reason === 'input') owner.noteActivity();
  if (reason === 'motion') surface.change = 0.5;
  await vi.advanceTimersByTimeAsync(17);
  expect(await owner.frame(reason === 'keyframe')).toHaveProperty('textureId');
  if (reason === 'motion') expect(source.next).toHaveBeenLastCalledWith(session, false, 17, true);
  else expect(source.next).toHaveBeenLastCalledWith(session, reason === 'input' || reason === 'keyframe', 17);
  released[2]();
  owner.stop();
});

it('flushes an update that missed every sample and stops sampling while input is active', async () => {
  vi.useFakeTimers();
  const { owner, surface, released, source, session } = setup(true);
  await owner.frame(true);
  released[0]();
  await vi.advanceTimersByTimeAsync(1100);
  surface.change = 0;
  await owner.frame(false);
  released[1]();
  await vi.advanceTimersByTimeAsync(17);
  expect(await owner.frame(false)).toMatchObject({ unchanged: true, coalescing: true });
  await vi.advanceTimersByTimeAsync(51);
  expect(await owner.frame(false)).toHaveProperty('textureId');
  expect(source.next).toHaveBeenLastCalledWith(session, true, 17, true);
  released[2]();
  owner.noteActivity();
  await vi.advanceTimersByTimeAsync(17);
  expect(await owner.frame(false)).toHaveProperty('textureId');
  expect(source.next).toHaveBeenLastCalledWith(session, false, 17);
  released[3]();
  owner.stop();
});

it('defaults to native textures on accelerated Apple silicon only and honors the override', () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  const arch = vi.spyOn(process, 'arch', 'get').mockReturnValue('arm64');
  expect(macGpuCaptureEnabled({})).toBe(true);
  vi.mocked(app.isHardwareAccelerationEnabled).mockReturnValueOnce(false);
  expect(macGpuCaptureEnabled({})).toBe(false);
  expect(macGpuCaptureEnabled({ XDT_REMOTE_DESKTOP_MAC_GPU_CAPTURE: '0' })).toBe(false);
  arch.mockReturnValue('x64');
  expect(macGpuCaptureEnabled({})).toBe(false);
  const enabled = { XDT_REMOTE_DESKTOP_MAC_GPU_CAPTURE: '1' };
  expect(macGpuCaptureEnabled(enabled)).toBe(true);
  expect(macGpuCaptureEnabled({ XDT_REMOTE_DESKTOP_MAC_GPU_CAPTURE: '0' })).toBe(false);
  expect(macGpuCaptureEnabled({ ...enabled, XDT_DISABLE_HARDWARE_ACCELERATION: '1' })).toBe(false);
  platform.mockReturnValue('win32');
  expect(macGpuCaptureEnabled(enabled)).toBe(false);
});

it('imports the selected screen only and pins its surface until Electron releases every reference', async () => {
  const { source, owner, textures, surface, imported, released, session } = setup();
  expect(source.open).toHaveBeenCalledWith(42, 60, 2560, false, [51, 62]);
  const frame = await owner.frame(true);
  expect(frame).toEqual({ textureId: expect.any(String), width: 1920, height: 1080,
    change: 0.25, cursor: null, pacedFps: 60 });
  expect(textures.importSharedTexture).toHaveBeenCalledWith(expect.objectContaining({
    textureInfo: expect.objectContaining({ pixelFormat: 'bgra', handle: { ioSurface: surface.handle } }),
  }));
  expect(textures.sendSharedTexture).toHaveBeenCalledWith(expect.objectContaining({
    importedSharedTexture: imported,
  }), (frame as { textureId: string }).textureId);
  expect(imported.release).toHaveBeenCalledOnce();
  owner.stop();
  owner.stop();
  expect(source.close).toHaveBeenCalledExactlyOnceWith(session);
  expect(source.release).not.toHaveBeenCalled();
  released[0]();
  released[0]();
  expect(source.release).toHaveBeenCalledExactlyOnceWith(surface.owner);
});

it('rejects a stale lease before import and after a pending transfer', async () => {
  const a = setup();
  const pending = a.owner.frame(true);
  a.current.mockReturnValue(false);
  expect(await pending).toBeNull();
  expect(a.textures.importSharedTexture).not.toHaveBeenCalled();
  expect(a.source.release).toHaveBeenCalledOnce();
  const b = setup();
  b.textures.sendSharedTexture.mockImplementationOnce(async () => { b.owner.stop(); });
  expect(await b.owner.frame(true)).toBeNull();
  expect(b.imported.release).toHaveBeenCalledOnce();
  expect(b.source.release).not.toHaveBeenCalled();
  b.released[0]();
  expect(b.source.release).toHaveBeenCalledOnce();
});

it('bounds outstanding surfaces, does not keep sending static frames and honors keyframes', async () => {
  vi.useFakeTimers();
  const { source, session, owner, released } = setup();
  await owner.frame(true);
  source.next.mockResolvedValueOnce(null);
  expect(await owner.frame(false)).toEqual({ unchanged: true, cursor: null });
  expect(source.next).toHaveBeenLastCalledWith(session, false, 17);
  await owner.frame(true);
  await owner.frame(false);
  const blocked = expect(owner.frame(false)).rejects.toThrow('DESKTOP_GPU_FRAME_BACKLOG');
  await vi.advanceTimersByTimeAsync(161);
  await blocked;
  expect(source.next).toHaveBeenCalledTimes(4);
  released[0]();
  expect(await owner.frame(true)).toHaveProperty('textureId');
  expect(source.next).toHaveBeenLastCalledWith(session, true, 17);
  owner.stop();
  released.forEach((release) => release());
});

it.each(['release', 'stop', 'revoke'])('lets a brief startup backlog drain before reading the latest surface (%s)', async (event) => {
  vi.useFakeTimers();
  const { owner, current, source, released } = setup();
  for (let i = 0; i < 3; i++) await owner.frame(i === 0);
  const pending = owner.frame(false);
  await vi.advanceTimersByTimeAsync(80);
  expect(source.next).toHaveBeenCalledTimes(3);
  if (event === 'revoke') current.mockReturnValue(false);
  if (event === 'stop') owner.stop();
  else released[0]();
  if (event === 'release') expect(await pending).toHaveProperty('textureId');
  else expect(await pending).toBeNull();
  expect(source.next).toHaveBeenCalledTimes(event === 'release' ? 4 : 3);
  owner.stop();
  released.forEach((release) => release());
  expect(vi.getTimerCount()).toBe(0);
});

it('separates a failed import from a failed transfer that already owns a texture', async () => {
  const { source, owner, textures, imported, released } = setup();
  textures.importSharedTexture.mockImplementationOnce(() => { throw new Error('import'); });
  await expect(owner.frame(true)).rejects.toThrow('import');
  expect(source.release).toHaveBeenCalledOnce();
  textures.sendSharedTexture.mockRejectedValueOnce(new Error('transfer'));
  await expect(owner.frame(true)).rejects.toThrow('transfer');
  expect(imported.release).toHaveBeenCalledOnce();
  expect(source.release).toHaveBeenCalledOnce();
  released[0]();
  expect(source.release).toHaveBeenCalledTimes(2);
});

it('ends a stalled transfer without reclaiming a buffer that may still be in use', async () => {
  vi.useFakeTimers();
  const { owner, source, textures, released, imported } = setup();
  textures.sendSharedTexture.mockImplementationOnce(() => new Promise(() => {}));
  const pending = expect(owner.frame(true)).rejects.toThrow('DESKTOP_GPU_TRANSFER_TIMEOUT');
  await vi.advanceTimersByTimeAsync(751);
  await pending;
  owner.stop();
  expect(imported.release).toHaveBeenCalledOnce();
  expect(source.release).not.toHaveBeenCalled();
  released[0]();
  expect(source.release).toHaveBeenCalledOnce();
});

it('forwards native onUserStopped while open and ignores late callbacks after stop', () => {
  const session = {};
  let nativeUserStopped: (() => void) | undefined;
  const source = {
    open: vi.fn((_d: number, _f: number, _e: number, _o: boolean, _ex: number[], onStop?: () => void) => {
      nativeUserStopped = onStop;
      return session;
    }),
    close: vi.fn(),
    next: vi.fn(),
    release: vi.fn(),
  };
  const onUserStopped = vi.fn();
  const target = { isDestroyed: vi.fn(() => false), mainFrame: {} } as unknown as Electron.WebContents;
  const owner = new MacGpuCapture(
    { target, current: () => true, display: '42', excluded: [], fps: 60, edge: 2560, onUserStopped },
    source,
    { importSharedTexture: vi.fn(), sendSharedTexture: vi.fn() } as unknown as Electron.SharedTexture,
  );
  expect(nativeUserStopped).toBeTypeOf('function');
  nativeUserStopped?.();
  expect(onUserStopped).toHaveBeenCalledOnce();
  owner.stop();
  nativeUserStopped?.();
  expect(onUserStopped).toHaveBeenCalledOnce();
});
