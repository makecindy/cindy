import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GHOST_ICON_PORTABLE_MAX_BYTES } from '../../../shared/ghost.js';
import { convertForgeIconFile } from '../forgeIconConversionProcess.js';

let workDir: string;

beforeEach(async () => {
  workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-forge-icon-test-'));
});

afterEach(async () => {
  await fs.promises.rm(workDir, { recursive: true, force: true });
});

describe('convertForgeIconFile', () => {
  it('真实 Sharp 路径对简洁图标输出 1024×1024 且满足跨端 180 KiB 上限', async () => {
    const input = path.join(workDir, 'input.png');
    await sharp({
      create: {
        width: 64,
        height: 32,
        channels: 4,
        background: { r: 20, g: 120, b: 200, alpha: 1 },
      },
    })
      .png()
      .toFile(input);

    const output = await convertForgeIconFile(input, 5);
    const metadata = await sharp(output).metadata();

    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(1024);
    expect(metadata.height).toBe(1024);
    expect(output.byteLength).toBeLessThanOrEqual(GHOST_ICON_PORTABLE_MAX_BYTES);
  });

  it('高复杂度图像在 1024×1024 超限时自动逐级缩放收敛到 <= 180 KiB PNG', async () => {
    const width = 1024;
    const height = 1024;
    const raw = Buffer.alloc(width * height * 4);
    let state = 0x9e3779b9;
    for (let i = 0; i < raw.length; i += 4) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[i] = state & 0xff;
      raw[i + 1] = (state >>> 8) & 0xff;
      raw[i + 2] = (state >>> 16) & 0xff;
      raw[i + 3] = 255;
    }
    const input = path.join(workDir, 'noisy.png');
    await sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 0 })
      .toFile(input);

    const output = await convertForgeIconFile(input, 5);
    const metadata = await sharp(output).metadata();

    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(metadata.height);
    expect(metadata.width).toBeLessThan(1024);
    expect(output.byteLength).toBeGreaterThan(0);
    expect(output.byteLength).toBeLessThanOrEqual(GHOST_ICON_PORTABLE_MAX_BYTES);
  });
});
