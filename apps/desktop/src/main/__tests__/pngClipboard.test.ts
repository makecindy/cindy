import type { IpcMainInvokeEvent, NativeImage } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { copyPngToClipboard, readImageFromClipboard } from '../pngClipboard';
import { MAX_CLIPBOARD_PNG_BYTES } from '../../shared/pngClipboard';
import { throwIpcError } from '../utils/ipcValidate';

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
const png = () => Uint8Array.from(pngBytes).buffer;
const event = {} as IpcMainInvokeEvent;

function harness() {
  const image = { isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) } as NativeImage;
  return { image, assertTrustedSender: vi.fn(), decode: vi.fn(() => image), write: vi.fn() };
}

describe('copyPngToClipboard', () => {
  it.each([undefined, 'graph TD; A-->B'])(
    'writes PNG and optional source text atomically: %s',
    (plainText) => {
      const deps = harness();
      copyPngToClipboard(event, { png: png(), plainText }, deps);
      expect(deps.assertTrustedSender).toHaveBeenCalledWith(event);
      expect(deps.decode).toHaveBeenCalledWith(pngBytes);
      expect(deps.write.mock.calls).toEqual([
        [{ image: deps.image, ...(plainText ? { text: plainText } : {}) }],
      ]);
    },
  );

  it('rejects an untrusted sender before inspecting payload or decoding', () => {
    const deps = harness();
    deps.assertTrustedSender.mockImplementation(() => throwIpcError('PERMISSION_DENIED', 'Denied'));
    expect(() => copyPngToClipboard(event, null, deps)).toThrow('[PERMISSION_DENIED]');
    expect(deps.decode).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it.each([
    null,
    {},
    { png: 'file:///tmp/image.png' },
    { png: new ArrayBuffer(32) },
    { png: new ArrayBuffer(33) },
    { png: png(), plainText: 42 },
    { png: png(), plainText: 'x'.repeat(4 * 1024 * 1024 + 1) },
  ])('rejects malformed payload without touching clipboard', (input) => {
    const deps = harness();
    expect(() => copyPngToClipboard(event, input, deps)).toThrow('[INVALID_PARAMS]');
    expect(deps.decode).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it('rejects oversized encoded bytes before decoding', () => {
    const deps = harness();
    expect(() =>
      copyPngToClipboard(event, { png: new ArrayBuffer(MAX_CLIPBOARD_PNG_BYTES + 1) }, deps),
    ).toThrow('[INVALID_PARAMS]');
    expect(deps.decode).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1],
    [1, 16_385],
    [16_385, 1],
    [5000, 5000],
  ])('rejects unsafe dimensions %s × %s before decoding', (width, height) => {
    const data = png();
    const view = new DataView(data);
    view.setUint32(16, width);
    view.setUint32(20, height);
    const deps = harness();
    expect(() => copyPngToClipboard(event, { png: data }, deps)).toThrow('[INVALID_PARAMS]');
    expect(deps.decode).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it('supports a bounded long conversation image', () => {
    const data = png();
    new DataView(data).setUint32(16, 800);
    new DataView(data).setUint32(20, 16_384);
    const deps = harness();
    deps.image.getSize = () => ({ width: 800, height: 16_384 });
    copyPngToClipboard(event, { png: data }, deps);
    expect(deps.write).toHaveBeenCalledOnce();
  });

  it.each(['empty', 'throw', 'dimensions'])(
    'leaves clipboard untouched on decode failure: %s',
    (failure) => {
      const deps = harness();
      if (failure === 'empty') deps.image.isEmpty = () => true;
      if (failure === 'dimensions') deps.image.getSize = () => ({ width: 2, height: 2 });
      if (failure === 'throw')
        deps.decode.mockImplementation(() => {
          throw new Error('decoder details');
        });
      expect(() => copyPngToClipboard(event, { png: png() }, deps)).toThrow('[INVALID_PARAMS]');
      expect(deps.write).not.toHaveBeenCalled();
    },
  );

  it('reports write failures without leaking native error details', () => {
    const deps = harness();
    deps.write.mockImplementation(() => {
      throw new Error('private native details');
    });
    expect(() => copyPngToClipboard(event, { png: png() }, deps)).toThrow(
      '[INTERNAL] Unable to write PNG to clipboard',
    );
  });
});

describe('readImageFromClipboard', () => {
  function readHarness(readPng: () => Uint8Array | null | Promise<Uint8Array | null>) {
    return {
      assertTrustedSender: vi.fn(),
      assertFocusedSender: vi.fn(),
      readPng: vi.fn(readPng),
      sleep: vi.fn(async () => undefined),
      onReadError: vi.fn(),
    };
  }

  it('returns PNG bytes immediately without retrying when clipboard has an image', async () => {
    const deps = readHarness(() => pngBytes);
    const result = await readImageFromClipboard(event, undefined, deps);
    expect(deps.assertTrustedSender).toHaveBeenCalledWith(event);
    expect(deps.assertFocusedSender).toHaveBeenCalledWith(event);
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(result).toEqual({
      buffer: new Uint8Array(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength),
      mimeType: 'image/png',
    });
  });

  it('retries briefly for delayed clipboard rendering and returns PNG once populated', async () => {
    let calls = 0;
    const deps = readHarness(() => {
      calls += 1;
      if (calls === 1) return null;
      if (calls === 2) return new Uint8Array(0);
      return pngBytes;
    });
    const result = await readImageFromClipboard(event, undefined, deps);
    expect(deps.sleep.mock.calls).toEqual([[40], [80]]);
    expect(deps.assertFocusedSender).toHaveBeenCalledTimes(3);
    expect(result?.buffer).toEqual(Uint8Array.from(pngBytes));
    expect(result?.mimeType).toBe('image/png');
  });

  it('returns null when clipboard stays empty across retries', async () => {
    const deps = readHarness(() => null);
    await expect(readImageFromClipboard(event, undefined, deps)).resolves.toBeNull();
    expect(deps.readPng).toHaveBeenCalledTimes(3);
    expect(deps.sleep.mock.calls).toEqual([[40], [80]]);
  });

  it('aborts retries when the sender loses focus during a delayed render wait', async () => {
    const deps = readHarness(() => null);
    deps.assertFocusedSender
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => throwIpcError('PERMISSION_DENIED', 'Unfocused'));
    await expect(readImageFromClipboard(event, undefined, deps)).rejects.toThrow('[PERMISSION_DENIED]');
    expect(deps.readPng).toHaveBeenCalledTimes(1);
    expect(deps.sleep).toHaveBeenCalledTimes(1);
  });

  it('rejects untrusted sender, unfocused sender, unexpected arguments, and oversized images', async () => {
    const untrusted = readHarness(() => pngBytes);
    untrusted.assertTrustedSender.mockImplementation(() => throwIpcError('PERMISSION_DENIED', 'Untrusted'));
    await expect(readImageFromClipboard(event, undefined, untrusted)).rejects.toThrow('[PERMISSION_DENIED]');
    expect(untrusted.readPng).not.toHaveBeenCalled();

    const unfocused = readHarness(() => pngBytes);
    unfocused.assertFocusedSender.mockImplementation(() => throwIpcError('PERMISSION_DENIED', 'Unfocused'));
    await expect(readImageFromClipboard(event, undefined, unfocused)).rejects.toThrow('[PERMISSION_DENIED]');
    expect(unfocused.readPng).not.toHaveBeenCalled();

    const withArgs = readHarness(() => pngBytes);
    await expect(readImageFromClipboard(event, { extra: true }, withArgs)).rejects.toThrow('[INVALID_PARAMS]');
    expect(withArgs.readPng).not.toHaveBeenCalled();

    const oversized = readHarness(() => new Uint8Array(MAX_CLIPBOARD_PNG_BYTES + 1));
    await expect(readImageFromClipboard(event, undefined, oversized)).rejects.toThrow('[INVALID_PARAMS]');
  });

  it('recovers from a transient native error and hides native details on persistent error', async () => {
    const recovering = readHarness(() => pngBytes);
    recovering.readPng
      .mockRejectedValueOnce(new Error('OpenClipboard busy'))
      .mockResolvedValueOnce(pngBytes);
    const recovered = await readImageFromClipboard(event, undefined, recovering);
    expect(recovered?.buffer).toEqual(Uint8Array.from(pngBytes));
    expect(recovering.onReadError).not.toHaveBeenCalled();

    const failing = readHarness(() => {
      throw new Error('sensitive clipboard error details');
    });
    const error = await readImageFromClipboard(event, undefined, failing).catch((e: Error) => e);
    expect(String(error)).toContain('[INTERNAL] Unable to read image from clipboard');
    expect(String(error)).not.toContain('sensitive clipboard error details');
    expect(failing.onReadError).toHaveBeenCalledTimes(1);
  });
});
