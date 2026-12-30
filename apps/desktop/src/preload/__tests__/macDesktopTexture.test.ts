// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { MacDesktopTexture } from '../macDesktopTexture';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function texture() {
  const frame = { close: vi.fn() };
  const imported = { getVideoFrame: vi.fn(() => frame), release: vi.fn() };
  return { frame, imported, value: imported as unknown as Electron.SharedTextureImported };
}
function target() {
  const canvas = document.createElement('canvas');
  canvas.id = 'cindy-mac-texture-test';
  document.body.appendChild(canvas);
  const drawImage = vi.fn();
  vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  return { canvas, drawImage };
}

it('consumes a surface once and releases the frame before the import', () => {
  const receiver = new MacDesktopTexture();
  const { canvas, drawImage } = target();
  const entry = texture();
  receiver.receive(entry.value, 'frame');
  expect(receiver.draw('frame', canvas.id)).toBe(true);
  expect(drawImage).toHaveBeenCalledWith(entry.frame, 0, 0);
  expect(entry.frame.close).toHaveBeenCalledOnce();
  expect(entry.imported.release).toHaveBeenCalledOnce();
  expect(entry.frame.close.mock.invocationCallOrder[0]).toBeLessThan(entry.imported.release.mock.invocationCallOrder[0]);
  receiver.clear();
  expect(entry.imported.release).toHaveBeenCalledOnce();
  expect(receiver.enabled).toBe(true);
});

it('releases abandoned and superseded imports without holding a stopped stream', () => {
  vi.useFakeTimers();
  const receiver = new MacDesktopTexture();
  const a = texture(), b = texture();
  receiver.receive(a.value, 'one');
  receiver.receive(b.value, 'two');
  expect(a.imported.release).toHaveBeenCalledOnce();
  expect(b.imported.release).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1001);
  expect(b.imported.release).toHaveBeenCalledOnce();
  expect(b.imported.getVideoFrame).not.toHaveBeenCalled();
});

it.each(['stale', 'detached', 'context lost'])('falls back safely on %s without drawing any subsequent surfaces', (reason) => {
  const receiver = new MacDesktopTexture();
  const { canvas, drawImage } = target();
  const a = texture(), b = texture();
  if (reason === 'detached') canvas.remove();
  if (reason === 'context lost') drawImage.mockImplementation(() => { throw new Error(); });
  receiver.receive(a.value, 'frame');
  expect(receiver.draw(reason === 'stale' ? 'old' : 'frame', canvas.id)).toBe(false);
  expect(receiver.enabled).toBe(false);
  if (reason === 'context lost') expect(a.frame.close).toHaveBeenCalledOnce();
  else expect(a.imported.getVideoFrame).not.toHaveBeenCalled();
  expect(a.imported.release).toHaveBeenCalledOnce();
  receiver.receive(b.value, 'late');
  expect(b.imported.release).toHaveBeenCalledOnce();
});
