import { describe, expect, it } from 'vitest';
import { compressInlineImage } from '../mcp-integrations/inlineImageCompressor.js';

let sharpAvailable = true;
let sharp: (typeof import('sharp'))['default'];
try {
  sharp = (await import('sharp')).default as unknown as (typeof import('sharp'))['default'];
} catch {
  sharpAvailable = false;
}

const TARGET = 140_000;

async function makeNoisePng(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed = Math.imul(seed, 5) + 0x7f4a7c15;
    raw[i] = seed & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

describe('compressInlineImage', () => {
  it('under-target input → null (inline as-is)', async () => {
    const small = Buffer.alloc(10_000, 3);
    expect(await compressInlineImage(small, 'image/png', { targetBytes: TARGET })).toBeNull();
  });

  it.skipIf(!sharpAvailable)('oversized PNG → webp under target bytes', async () => {
    const big = await makeNoisePng(1376, 768);
    expect(big.byteLength).toBeGreaterThan(TARGET);
    const out = await compressInlineImage(big, 'image/png', { targetBytes: TARGET });
    expect(out).not.toBeNull();
    expect(out!.mime).toBe('image/webp');
    expect(out!.buffer.byteLength).toBeLessThanOrEqual(TARGET);
  });

  it.skipIf(!sharpAvailable)('undecodable oversized input → null, never throws', async () => {
    const garbage = Buffer.alloc(300_000, 0xab);
    expect(
      await compressInlineImage(garbage, 'image/png', { targetBytes: TARGET }),
    ).toBeNull();
  });
});
