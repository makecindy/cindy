import sharp from 'sharp';
import { assert, expect, it } from 'vitest';
import { fullDecodeBytes, progressiveDetailBytes, RENDER_OVERHEAD } from '../largeImageMemory';
import { renderLargeImage } from '../largeImageProcess';
import { progressiveJpegPreview } from '../progressiveJpeg';

function progressiveFixture(width = 18435, height = 958) {
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const segment = (marker: number, ...bytes: number[]) => {
    const length = bytes.length + 2;
    return Buffer.from([0xff, marker, length >> 8, length & 255, ...bytes]);
  };
  const plus32 = '0100000';
  const minus32 = '0011111';
  const pattern = (plus32 + minus32 + plus32 + minus32 + plus32 + minus32).repeat(4);
  const dc = Buffer.alloc(blocks * 21 / 8, Buffer.from(pattern.match(/.{8}/g)!.map(value => parseInt(value, 2))));
  const oneCode = [1, ...Array(15).fill(0)];
  const header = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xdb, 0, ...Array(64).fill(8)),
    segment(0xc2, 8, height >> 8, height, width >> 8, width, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0),
    segment(0xc4, 0, ...oneCode, 6, 0x10, ...oneCode, 0),
    segment(0xda, 3, 1, 0, 2, 0, 3, 0, 0, 0, 0),
  ]);
  const ac = [1, 2, 3].flatMap(id => [segment(0xda, 1, id, 0, 1, 63, 0), Buffer.alloc(blocks / 8)]);
  const bytes = Buffer.concat([header, dc, ...ac, Buffer.from([0xff, 0xd9])]);
  return { bytes, start: header.length, end: header.length + dc.length, width, height };
}

it('produces the same three WebPs as native 1/8 decoding with partial edge blocks and a restricted budget', async () => {
  const { bytes } = progressiveFixture();
  const result = await renderLargeImage({ bytes, memoryLimit: RENDER_OVERHEAD });
  assert(result !== 'original');
  const { data, info } = await sharp(bytes).resize(2048, 2048, { fit: 'inside' }).raw().toBuffer({ resolveWithObject: true });
  const image = () => sharp(data, { raw: info });
  expect(Buffer.from(result.fit).equals(await image().webp({ quality: 86 }).toBuffer())).toBe(true);
  for (const [preview, edge] of [[result.thumb, 256], [result.hover, 1024]] as const) {
    const expected = await image().resize(edge, edge, { fit: 'inside' }).webp().toBuffer();
    expect(Buffer.from(preview!).equals(expected)).toBe(true);
  }
});

it('declines other shrink factors, orientations, profiles, sampling and incomplete or invalid scans', async () => {
  const { bytes, start, end } = progressiveFixture();
  const meta = await sharp(bytes).metadata();
  expect(progressiveJpegPreview(bytes, meta)?.raw).toEqual({ width: 2304, height: 119, channels: 3 });
  for (const change of [
    { orientation: 6 }, { hasProfile: true }, { chromaSubsampling: '4:2:0' }, { isProgressive: false },
    { width: 65535, height: 65535 },
  ]) expect(progressiveJpegPreview(bytes, { ...meta, ...change })).toBeNull();
  for (const [position, value] of [
    [start - 1, 1], [start - 3, 1], [start - 9, 3], [start, 0x80], [start + 1, 0xff],
    [end - 1, 0xff], [end + 1, 0xd0], [bytes.length - 1, 0], [4, 0xff],
    [bytes.indexOf(Buffer.from([0xff, 0xc4])) + 5, 2],
  ]) {
    const damaged = Buffer.from(bytes);
    damaged[position] = value;
    expect(progressiveJpegPreview(damaged, meta)).toBeNull();
  }
  expect(progressiveJpegPreview(Buffer.concat([bytes.subarray(0, end - 1), bytes.subarray(end)]), meta)).toBeNull();
});

it.each([[18000, 1024], [19000, 832]])('keeps native scaling for %i by %i', async (width, height) => {
  const { bytes } = progressiveFixture(width, height);
  expect(progressiveJpegPreview(bytes, await sharp(bytes).metadata())).toBeNull();
});

it('does not silently upgrade a limited request to full decode for a different scan layout', async () => {
  const { bytes, start, width, height } = progressiveFixture();
  bytes[start - 1] = 1;
  await expect(renderLargeImage({ bytes, memoryLimit: RENDER_OVERHEAD })).rejects.toThrow('Insufficient image decode budget');
  const result = await renderLargeImage({ bytes, memoryLimit: fullDecodeBytes(width * height) });
  assert(result !== 'original');
  expect(await sharp(result.fit).metadata()).toMatchObject({ width: 2048 });
});

it('budgets the aligned coefficient planes and the actual crop before requesting original detail', async () => {
  const { bytes, width, height } = progressiveFixture();
  const detail = { level: 0, x: 2, y: 0, columns: 1, rows: 1 };
  const crop = { width: 512, height: 512 };
  const limit = progressiveDetailBytes(width, height, crop);
  expect(limit).toBe(RENDER_OVERHEAD + 18440 * 960 * 6 + 4 * 512 * 512);
  expect(limit).toBeLessThan(fullDecodeBytes(width * height, detail));
  await expect(renderLargeImage({ bytes, detail, memoryLimit: limit - 1 })).rejects.toThrow('Insufficient image decode budget');
  const result = await renderLargeImage({ bytes, detail, memoryLimit: limit });
  assert(result !== 'original');
  const { fit } = result;
  const expected = await sharp(bytes).extract({ left: 1024, top: 0, ...crop }).webp({ quality: 90 }).toBuffer();
  expect(Buffer.from(fit).equals(expected)).toBe(true);
});

it('uses the crop budget for an ICC-tagged progressive JPEG without bypassing native colour conversion', async () => {
  const { bytes, width, height } = progressiveFixture();
  const sample = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'black' } })
    .withIccProfile('srgb').jpeg().toBuffer();
  const { icc } = await sharp(sample).metadata();
  assert(icc);
  const profile = Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([1, 1]), icc]);
  const length = profile.length + 2;
  const input = Buffer.concat([bytes.subarray(0, 2), Buffer.from([255, 226, length >> 8, length]), profile, bytes.subarray(2)]);
  const meta = await sharp(input).metadata();
  expect(meta.hasProfile).toBe(true);
  expect(progressiveJpegPreview(input, meta)).toBeNull();
  const detail = { level: 0, x: 2, y: 0, columns: 1, rows: 1 };
  const region = { left: 1024, top: 0, width: 512, height: 512 };
  const memoryLimit = progressiveDetailBytes(width, height, region);
  expect(memoryLimit).toBeLessThan(fullDecodeBytes(width * height, detail));
  await expect(renderLargeImage({ bytes: input, detail, memoryLimit: memoryLimit - 1 }))
    .rejects.toThrow('Insufficient image decode budget');
  const result = await renderLargeImage({ bytes: input, detail, memoryLimit });
  assert(result !== 'original');
  const expected = await sharp(input).extract(region).webp({ quality: 90 }).toBuffer();
  expect(Buffer.from(result.fit).equals(expected)).toBe(true);
});
