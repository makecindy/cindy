import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareState } from '../decisionInput.js';

const mocks = vi.hoisted(() => {
  const metadata = vi.fn();
  return { metadata, sharp: vi.fn(() => ({ metadata })), normalize: vi.fn() };
});

vi.mock('../../utils/lazySharp.js', () => ({ getSharp: () => mocks.sharp }));
vi.mock('../../maker-host/anthropic-image-codec.js', () => ({
  desktopAnthropicImageCodec: { normalize: mocks.normalize },
}));

const normalizedPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE1sAAAAASUVORK5CYII=';
const image = { type: 'image_url', image_url: { url: '/example.png' } };
const context = {
  assertCurrent: () => {},
  readImage: async () => Buffer.from(normalizedPng, 'base64'),
};

describe('prepareState', () => {
  beforeEach(() => {
    mocks.metadata.mockReset().mockResolvedValue({ width: 1600, height: 256 });
    mocks.normalize.mockResolvedValue({ data: normalizedPng, mediaType: 'image/png' });
  });

  it('returns the normalized image for OpenAI without reading its metadata again', async () => {
    await expect(prepareState([image], context, 'gpt-6-luna')).resolves.toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${normalizedPng}` } },
    ]);
    expect(mocks.metadata).toHaveBeenCalledOnce();
  });

  it('rejects a typesafe image whose short edge falls below 256 pixels after resizing', async () => {
    mocks.metadata.mockResolvedValueOnce({ width: 1600, height: 256 })
      .mockResolvedValueOnce({ width: 1568, height: 251 });

    await expect(prepareState([image], context, 'typesafe/jev-1.14')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: '图片缩放后短边不足 256 像素，请裁剪后重试',
    });
    expect(mocks.metadata).toHaveBeenCalledTimes(2);
  });
});
