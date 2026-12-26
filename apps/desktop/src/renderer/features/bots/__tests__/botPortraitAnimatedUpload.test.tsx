// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotPortraitPicker } from '../BotPortraitPicker';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const chooseAvatar = vi.fn();
const close = vi.fn();
const decoders = vi.fn();
const decodeFrame = vi.fn();
const closeFrame = vi.fn();
const closeDecoder = vi.fn();
const frame = { image: { close: closeFrame } };

function chunk(id: string, data: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from(id, 'latin1'), size, data, Buffer.alloc(data.length % 2)]);
}

async function animatedWebp(attached: Buffer[]) {
  const pixels = Buffer.alloc(8 * 8 * 4 * 2);
  for (let i = 0; i < pixels.length; i += 4) pixels.set(i < pixels.length / 2 ? [200, 40, 10, 128] : [10, 60, 220, 255], i);
  const source = await sharp(pixels, { raw: { width: 8, height: 16, pageHeight: 8, channels: 4 } })
    .webp({ lossless: true, loop: 0, delay: [70, 130] }).toBuffer();
  const output = Buffer.concat([source, ...attached]);
  output.writeUInt32LE(output.length - 8, 4);
  if (attached.length) output[20] |= 0x0c;
  return output;
}

const upload = async (bytes: Buffer) => {
  chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: `data:image/webp;base64,${bytes.toString('base64')}` });
  const onChange = vi.fn();
  render(<BotPortraitPicker allowAnimatedUpload onChange={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
  fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
  return { onChange, dialog: within(await screen.findByRole('alertdialog')) };
};

beforeEach(() => {
  Object.assign(window, { electronAPI: { localDb: { bots: { chooseAvatarSource: chooseAvatar } } } });
  URL.createObjectURL = vi.fn(() => 'blob:synthetic');
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('Image', class {
    naturalWidth = 8;
    naturalHeight = 8;
    onload: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  });
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 8, height: 8, close })));
  decodeFrame.mockReset().mockResolvedValue(frame);
  vi.stubGlobal('ImageDecoder', class {
    tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } };
    decode = decodeFrame;
    close = closeDecoder;
    constructor({ data }: { data: Uint8Array }) {
      decoders();
      this.tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: Buffer.from(data).toString('latin1').split('ANMF').length - 1 } };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('metadata in an animated buddy portrait', () => {
  it('submits the animation without EXIF, XMP or unknown chunks', async () => {
    const clean = await animatedWebp([]);
    const tiff = Buffer.from('49492a000800000000000000000053594e5448455449432d45584946', 'hex');
    const { onChange, dialog } = await upload(await animatedWebp([
      chunk('EXIF', tiff),
      chunk('XMP ', Buffer.from('<x>SYNTHETIC-XMP</x>!')),
      chunk('C2PA', Buffer.from('SYNTHETIC-C2PA')),
    ]));
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    const saved = Buffer.from(onChange.mock.calls[0][0].split(',')[1], 'base64');
    expect(saved.includes('SYNTHETIC')).toBe(false);
    expect(saved.equals(clean)).toBe(true);
  });

  it('submits an animation without metadata unchanged', async () => {
    const clean = await animatedWebp([]);
    const { onChange, dialog } = await upload(clean);
    fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith(`data:image/webp;base64,${clean.toString('base64')}`));
  });

  it('only offers a still crop when the file cannot be verified', async () => {
    const { onChange, dialog } = await upload(Buffer.concat([await animatedWebp([]), Buffer.from('SYNTHETIC-TAIL')]));
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });
});

function container(source: Buffer, frames: number, edge = 8, payload?: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let offset = 12; offset < source.length;) {
    const size = source.readUInt32LE(offset + 4);
    parts.push(source.subarray(offset, offset + 8 + size + size % 2));
    offset += 8 + size + size % 2;
  }
  const isFrame = (part: Buffer) => part.toString('latin1', 0, 4) === 'ANMF';
  const sample = parts.find(isFrame)!;
  const repeated = payload ? chunk('ANMF', Buffer.concat([sample.subarray(8, 24), chunk('VP8L', payload)])) : sample;
  const output = Buffer.concat([source.subarray(0, 12), ...parts.filter(part => !isFrame(part)), ...Array<Buffer>(frames).fill(repeated)]);
  output.writeUInt32LE(output.length - 8, 4);
  output.writeUIntLE(edge - 1, 24, 3);
  output.writeUIntLE(edge - 1, 27, 3);
  return output;
}

describe('eligibility to keep an animated buddy portrait', () => {
  const expectStillCrop = (dialog: ReturnType<typeof within>) => {
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    expect(dialog.getByRole('button', { name: 'settings.userProfile.edit.crop.done' })).toBeTruthy();
  };

  it('decodes every frame and releases each one before offering the animation', async () => {
    const { dialog } = await upload(container(await animatedWebp([]), 5));
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(decodeFrame.mock.calls).toEqual([0, 1, 2, 3, 4].map(frameIndex => [{ frameIndex }]));
    expect(closeFrame).toHaveBeenCalledTimes(5);
    expect(closeDecoder).toHaveBeenCalledTimes(decoders.mock.calls.length);
  });

  it('only offers a still crop when a later frame cannot be decoded', async () => {
    decodeFrame.mockResolvedValueOnce(frame).mockResolvedValueOnce(frame)
      .mockRejectedValueOnce(new DOMException('damaged frame', 'EncodingError'));
    const { onChange, dialog } = await upload(container(await animatedWebp([]), 5));
    expectStillCrop(dialog);
    expect(onChange).not.toHaveBeenCalled();
    expect(decodeFrame).toHaveBeenCalledTimes(3);
    expect(closeFrame).toHaveBeenCalledTimes(2);
    expect(closeDecoder).toHaveBeenCalledTimes(decoders.mock.calls.length);
  });

  it.each([
    ['frames', 300, 8, true],
    ['frames', 301, 8, false],
    ['canvas pixels', 4, 4000, true],
    ['canvas pixels', 5, 4000, false],
  ])('applies the %s budget before creating a decoder (%i frames at %i px)', async (_label, frames, edge, kept) => {
    const { dialog } = await upload(container(await animatedWebp([]), frames, edge));
    if (kept) {
      expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('true');
      expect(closeFrame).toHaveBeenCalledTimes(frames);
    } else {
      expectStillCrop(dialog);
      expect(decoders).not.toHaveBeenCalled();
    }
  });

  it('only offers a still crop when the decoder is unavailable', async () => {
    vi.stubGlobal('ImageDecoder', undefined);
    const { dialog } = await upload(await animatedWebp([]));
    expectStillCrop(dialog);
  });

  it('keeps explaining the file size limit without decoding an oversized animation', async () => {
    const { dialog } = await upload(container(await animatedWebp([]), 301, 8, Buffer.alloc(18_000)));
    expect(dialog.getByText('bots.profile.avatarAnimationTooLarge')).toBeTruthy();
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(decodeFrame).not.toHaveBeenCalled();
  });

  async function uploadWithPendingFrame() {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<typeof frame>();
    decodeFrame.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const bytes = await animatedWebp([]);
    chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: `data:image/webp;base64,${bytes.toString('base64')}` });
    const onChange = vi.fn();
    const view = render(<BotPortraitPicker allowAnimatedUpload allowLiveAvatar onChange={onChange} />);
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    open();
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    await act(() => started.promise);
    return { finish: () => act(async () => pending.resolve(frame)), onChange, open, view };
  }

  it('stops decoding when another portrait is chosen and still accepts the next upload', async () => {
    const { finish, onChange, open } = await uploadWithPendingFrame();
    open();
    fireEvent.click(screen.getByRole('radio'));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('cindy://avatar/live/blackcat');
    expect(closeDecoder).toHaveBeenCalledOnce();
    await finish();
    expect(closeFrame).toHaveBeenCalledOnce();
    expect(closeDecoder).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    open();
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    expect(within(await screen.findByRole('alertdialog')).getByRole('switch')).toBeTruthy();
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('stops decoding when the picker unmounts', async () => {
    const { finish, onChange, view } = await uploadWithPendingFrame();
    view.unmount();
    expect(closeDecoder).toHaveBeenCalledOnce();
    await finish();
    expect(closeFrame).toHaveBeenCalledOnce();
    expect(closeDecoder).toHaveBeenCalledOnce();
    expect(decoders).toHaveBeenCalledOnce();
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('reading an animated upload only once', () => {
  const ordinary = async () => container(await animatedWebp([]), 3);
  const oversized = async () => container(await animatedWebp([]), 301, 8, Buffer.alloc(18_000));

  it('offers the animation from the trial decode without opening a second decoder', async () => {
    const bytes = await ordinary();
    const { onChange, dialog } = await upload(bytes);
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(decoders).toHaveBeenCalledOnce();
    expect(closeDecoder).toHaveBeenCalledOnce();
    fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith(`data:image/webp;base64,${bytes.toString('base64')}`));
  });

  it('explains the size limit and allows a still crop without opening a decoder', async () => {
    const { dialog } = await upload(await oversized());
    expect(dialog.getByText('bots.profile.avatarAnimationTooLarge')).toBeTruthy();
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    expect(dialog.getByRole('button', { name: 'settings.userProfile.edit.crop.done' })).toBeTruthy();
    expect(createImageBitmap).toHaveBeenCalledOnce();
    expect(decoders).not.toHaveBeenCalled();
  });

  it('keeps the regular crop for an oversized animation when the decoder is unavailable', async () => {
    vi.stubGlobal('ImageDecoder', undefined);
    const { dialog } = await upload(await oversized());
    expect(dialog.getByText('settings.userProfile.edit.crop.description')).toBeTruthy();
    expect(dialog.getByRole('group')).toBeTruthy();
  });

  it('keeps the regular crop when the decoder finds a single frame', async () => {
    vi.stubGlobal('ImageDecoder', class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 1 } };
      decode = decodeFrame;
      close = closeDecoder;
    });
    const { dialog } = await upload(await ordinary());
    expect(dialog.getByText('settings.userProfile.edit.crop.description')).toBeTruthy();
    expect(dialog.queryByRole('switch')).toBeNull();
  });

  it.each([
    ['an ordinary', 'replaced', ordinary, 1],
    ['an ordinary', 'unmounted', ordinary, 1],
    ['an oversized', 'replaced', oversized, 0],
    ['an oversized', 'unmounted', oversized, 0],
  ] as const)('drops %s animation %s while its still frame loads', async (_size, action, build, opened) => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<ImageBitmap>();
    vi.mocked(createImageBitmap).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const bytes = await build();
    chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: `data:image/webp;base64,${bytes.toString('base64')}` });
    const onChange = vi.fn();
    const view = render(<BotPortraitPicker allowAnimatedUpload allowLiveAvatar onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    await act(() => started.promise);
    if (action === 'unmounted') view.unmount();
    else {
      fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
      fireEvent.click(screen.getByRole('radio'));
    }
    await act(async () => pending.resolve({ width: 8, height: 8, close } as unknown as ImageBitmap));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onChange.mock.calls).toEqual(action === 'replaced' ? [['cindy://avatar/live/blackcat']] : []);
    expect(decoders).toHaveBeenCalledTimes(opened);
    expect(closeDecoder).toHaveBeenCalledTimes(opened);
  });
});

describe('diagnosing an animation that could not be kept', () => {
  type Stage = 'open' | 'tracks' | 'frames' | 'rewrite';
  const logToMain = vi.fn();
  const damaged = (name = 'EncodingError') => new DOMException('/synthetic/private/portrait.webp SYNTHETIC-DETAIL', name);
  const dirtyWebp = () => animatedWebp([chunk('XMP ', Buffer.from('SYNTHETIC-XMP'))]);

  const failAt = (stage: Stage, fail: () => Promise<never>) => {
    if (stage === 'frames') decodeFrame.mockResolvedValueOnce(frame).mockImplementationOnce(fail);
    else if (stage === 'rewrite') {
      vi.stubGlobal('FileReader', class {
        error: unknown = null;
        onerror: (() => void) | null = null;
        readAsDataURL() {
          fail().catch((error: unknown) => {
            this.error = error;
            this.onerror?.();
          });
        }
      });
    } else {
      vi.stubGlobal('ImageDecoder', class {
        tracks: { ready: Promise<never> };
        decode = decodeFrame;
        close = closeDecoder;
        constructor() {
          decoders();
          if (stage === 'open') throw damaged();
          this.tracks = { ready: fail() };
        }
      });
    }
  };

  beforeEach(() => {
    Object.assign(window.electronAPI, { logToMain });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => vi.mocked(console.warn).mockRestore());

  it.each<Stage>(['open', 'tracks', 'frames', 'rewrite'])('records one controlled warning when the %s stage fails', async (stage) => {
    failAt(stage, () => Promise.reject(damaged()));
    const { onChange, dialog } = await upload(await dirtyWebp());
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    expect(logToMain.mock.calls).toEqual([[
      'warn',
      'AnimatedUpload',
      `animation not kept ${JSON.stringify({ operation: 'prepare-animated-upload', stage, code: 'EncodingError' })}`,
    ]]);
    expect(chooseAvatar).toHaveBeenCalledOnce();
    expect(decoders).toHaveBeenCalledOnce();
    expect(createImageBitmap).toHaveBeenCalledOnce();
  });

  it.each([
    ['an unlisted exception name', damaged('SYNTHETIC-CODE')],
    ['a forged code', Object.assign(new Error('SYNTHETIC-DETAIL'), { name: 'EncodingError', code: 'SYNTHETIC-CODE' })],
    ['a thrown string', 'SYNTHETIC-DETAIL'],
    ['a missing reason', null],
  ])('records %s as unknown', async (_label, reason) => {
    failAt('tracks', () => Promise.reject(reason));
    await upload(await dirtyWebp());
    expect(logToMain).toHaveBeenCalledOnce();
    expect(logToMain.mock.calls[0][2]).toContain('"code":"UNKNOWN"');
    expect(JSON.stringify([logToMain.mock.calls, vi.mocked(console.warn).mock.calls])).not.toContain('SYNTHETIC');
  });

  it.each([
    ['a still PNG', () => sharp({ create: { width: 8, height: 8, channels: 4, background: '#123456' } }).png().toBuffer()],
    ['a still WebP', () => sharp({ create: { width: 8, height: 8, channels: 4, background: '#123456' } }).webp().toBuffer()],
    ['a cleaned animation', dirtyWebp],
    ['unverifiable trailing bytes', async () => Buffer.concat([await animatedWebp([]), Buffer.from('SYNTHETIC-TAIL')])],
    ['an animation over the decode budget', async () => container(await animatedWebp([]), 301)],
    ['an oversized animation', async () => container(await animatedWebp([]), 301, 8, Buffer.alloc(18_000))],
  ])('stays quiet for %s', async (_label, build) => {
    await upload(await build());
    expect(logToMain).not.toHaveBeenCalled();
  });

  it('stays quiet when the decoder is unavailable', async () => {
    vi.stubGlobal('ImageDecoder', undefined);
    await upload(await dirtyWebp());
    expect(logToMain).not.toHaveBeenCalled();
  });

  it('stays quiet when the decoder finds a single frame', async () => {
    vi.stubGlobal('ImageDecoder', class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 1 } };
      decode = decodeFrame;
      close = closeDecoder;
    });
    await upload(await dirtyWebp());
    expect(logToMain).not.toHaveBeenCalled();
  });

  it.each([
    ['tracks', 'replaced'],
    ['tracks', 'unmounted'],
    ['frames', 'replaced'],
    ['frames', 'unmounted'],
    ['rewrite', 'replaced'],
    ['rewrite', 'unmounted'],
  ] as const)('stays quiet when the upload is %s-pending and then %s', async (stage, action) => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<never>();
    failAt(stage, () => {
      started.resolve();
      return pending.promise;
    });
    const bytes = await dirtyWebp();
    chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: `data:image/webp;base64,${bytes.toString('base64')}` });
    const onChange = vi.fn();
    const view = render(<BotPortraitPicker allowAnimatedUpload allowLiveAvatar onChange={onChange} />);
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    open();
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    await act(() => started.promise);
    if (action === 'unmounted') view.unmount();
    else {
      open();
      fireEvent.click(screen.getByRole('radio'));
    }
    await act(async () => pending.reject(damaged('AbortError')));
    expect(logToMain).not.toHaveBeenCalled();
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onChange.mock.calls).toEqual(action === 'replaced' ? [['cindy://avatar/live/blackcat']] : []);
  });
});

describe('an animated GIF buddy portrait', () => {
  async function gifBytes(frames = 3) {
    const pixels = Buffer.alloc(8 * 8 * 4 * frames);
    for (let frame = 0; frame < frames; frame += 1) {
      const color = frame % 3 === 0 ? [255, 40, 10, 255] : frame % 3 === 1 ? [10, 220, 60, 255] : [20, 60, 240, 255];
      for (let pixel = 0; pixel < 8 * 8; pixel += 1) {
        pixels.set(color, (frame * 8 * 8 + pixel) * 4);
      }
    }
    const pipeline = sharp(pixels, { raw: { width: 8, height: 8 * frames, pageHeight: 8, channels: 4 } });
    return (frames > 1 ? pipeline.gif({ loop: 0, delay: Array<number>(frames).fill(100) }) : pipeline.gif()).toBuffer();
  }

  function gifWithComment(gif: Buffer, minimumSize: number): Buffer {
    const blocks: Buffer[] = [Buffer.from([0x21, 0xfe])];
    let remaining = Math.max(1, minimumSize - gif.length - 4);
    while (remaining > 0) {
      const size = Math.min(255, remaining);
      blocks.push(Buffer.from([size]), Buffer.alloc(size, 0x41));
      remaining -= size;
    }
    blocks.push(Buffer.from([0]));
    return Buffer.concat([gif.subarray(0, gif.length - 1), ...blocks, gif.subarray(gif.length - 1)]);
  }

  function stubGifDecoder(frameCount: number) {
    const close = vi.fn();
    const types: string[] = [];
    vi.stubGlobal('ImageDecoder', class {
      tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } };
      decode = decodeFrame;
      close = close;
      constructor(options: ImageDecoderInit) {
        types.push(options.type);
        this.tracks = { ready: Promise.resolve(), selectedTrack: { frameCount } };
      }
    });
    return { close, types };
  }

  const uploadGif = async (bytes: Buffer, value?: string) => {
    chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: `data:image/gif;base64,${bytes.toString('base64')}` });
    const onChange = vi.fn();
    render(<BotPortraitPicker allowAnimatedUpload value={value} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    return { onChange, dialog: within(await screen.findByRole('alertdialog')) };
  };

  it('keeps the original GIF bytes when saving', async () => {
    const bytes = await gifBytes(3);
    const { close, types } = stubGifDecoder(3);
    const { onChange, dialog } = await uploadGif(bytes);
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(dialog.getByText('bots.profile.avatarOriginal')).toBeTruthy();
    expect(types).toEqual(['image/gif']);
    expect(decodeFrame.mock.calls).toEqual([0, 1, 2].map(frameIndex => [{ frameIndex }]));
    expect(close).toHaveBeenCalledOnce();
    fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith(`data:image/gif;base64,${bytes.toString('base64')}`));
  });

  it('falls back to a still crop when animation is turned off and allows cancelling', async () => {
    const bytes = await gifBytes(3);
    stubGifDecoder(3);
    const { onChange, dialog } = await uploadGif(bytes, 'old-portrait.png');
    fireEvent.click(dialog.getByRole('switch'));
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(dialog.getByText('bots.profile.avatarStaticCrop')).toBeTruthy();
    expect(dialog.getByRole('group')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'settings.userProfile.edit.cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('exports a still crop when animation is turned off', async () => {
    const bytes = await gifBytes(3);
    stubGifDecoder(3);
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
    } as unknown as CanvasRenderingContext2D);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback, type) {
      callback(new Blob([new Uint8Array([1, 2, 3])], { type }));
    });
    try {
      const { onChange, dialog } = await uploadGif(bytes);
      fireEvent.click(dialog.getByRole('switch'));
      fireEvent.click(dialog.getByRole('button', { name: 'settings.userProfile.edit.crop.done' }));
      await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
      expect(onChange.mock.calls[0][0]).toMatch(/^data:image\/png;base64,/);
    } finally {
      getContext.mockRestore();
      toBlob.mockRestore();
    }
  });

  it('only offers a still crop for a single-frame GIF', async () => {
    const { onChange, dialog } = await uploadGif(await gifBytes(1));
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    expect(dialog.getByText('settings.userProfile.edit.crop.description')).toBeTruthy();
    expect(decoders).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('only offers a still crop when a GIF frame cannot be decoded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bytes = await gifBytes(3);
      const { close } = stubGifDecoder(3);
      decodeFrame.mockResolvedValueOnce(frame).mockRejectedValueOnce(new DOMException('damaged frame', 'EncodingError'));
      const { onChange, dialog } = await uploadGif(bytes);
      expect(dialog.queryByRole('switch')).toBeNull();
      expect(dialog.getByRole('group')).toBeTruthy();
      expect(onChange).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('explains the size limit and only offers a still crop for a GIF over 5 MB', async () => {
    const bytes = gifWithComment(await gifBytes(3), 5 * 1024 * 1024 + 1);
    const { onChange, dialog } = await uploadGif(bytes);
    expect(dialog.getByText('bots.profile.avatarAnimationTooLarge')).toBeTruthy();
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    expect(decoders).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the regular crop for an oversized GIF when the decoder is unavailable', async () => {
    vi.stubGlobal('ImageDecoder', undefined);
    const bytes = gifWithComment(await gifBytes(3), 5 * 1024 * 1024 + 1);
    const { dialog } = await uploadGif(bytes);
    expect(dialog.getByText('settings.userProfile.edit.crop.description')).toBeTruthy();
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
  });
});
