import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORDMARKS = ['cindy-standard-black.png', 'cindy-standard-white.png'];
const FRAME_WIDTH = 79;
const FRAME_HEIGHT = 25;

function readPngHeader(name: string) {
  const bytes = readFileSync(resolve(process.cwd(), 'assets/onboarding', name));
  return {
    signature: bytes.subarray(0, 8).toString('hex'),
    chunk: bytes.subarray(12, 16).toString('latin1'),
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    colorType: bytes[25],
  };
}

describe.each(WORDMARKS)('onboarding wordmark %s', (name) => {
  it('stays a transparent PNG no larger than 480 x 160 px', () => {
    const header = readPngHeader(name);

    expect(header.signature).toBe('89504e470d0a1a0a');
    expect(header.chunk).toBe('IHDR');
    expect(header.width).toBeLessThanOrEqual(480);
    expect(header.height).toBeLessThanOrEqual(160);
    expect(header.colorType).toBe(6);
  });

  it('keeps its proportions and covers its 79 x 25 pt frame at 3x', () => {
    const { width, height } = readPngHeader(name);

    expect(width / height).toBeCloseTo(6828 / 2332, 2);
    expect(1 / Math.min(FRAME_WIDTH / width, FRAME_HEIGHT / height)).toBeGreaterThanOrEqual(3);
  });
});
