import { afterEach, expect, it, vi } from 'vitest';
import { MacGpuCapture, macGpuCaptureEnabled } from '../macGpuCapture';

vi.mock('electron', () => ({ sharedTexture: { importSharedTexture: vi.fn() } }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn() }) }));
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function setup() {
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
    target, current, display: '42', excluded: [51, 62], fps: 60, edge: 2560,
  }, source, textures as unknown as Electron.SharedTexture);
  return { current, source, owner, surface, textures, released, imported, session, target };
}

it('restricts native textures to enabled Mac sessions with GPU acceleration', () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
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
