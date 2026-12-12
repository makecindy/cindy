import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

const h = vi.hoisted(() => ({ dir: '', picker: vi.fn(), db: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  dialog: { showOpenDialog: h.picker },
}));
vi.mock('../../shared/wallpaper-video-manifest.json', () => ({ default: {} }));
vi.mock('../localDb/client/current.js', () => ({
  getDbClient: h.db,
  getCurrentDbClientSnapshot: h.db,
}));
vi.mock('../appSessionState.js', () => ({
  getActiveAppSession: () => {
    throw new Error('Wallpaper must not read the account');
  },
  activeOwnerScopeKey: () => {
    throw new Error('Wallpaper must not read the account');
  },
}));

import {
  importCustomWallpaper,
  removeCustomWallpaper,
} from '../custom-wallpaper';
import {
  customWallpaperStore,
  readReferencedClientWallpaperUrls,
} from '../custom-wallpaper-settings';
import {
  listBlobFiles,
  readClientWallpaperFile,
} from '../cindy-media/blobStore.desktop';
import {
  isCustomWallpaperParallax,
} from '../../shared/appearanceSettings';
import { parseParallaxWallpaperScene } from '@cindy/maker-shared/parallax-wallpaper';

const parent = {} as never;

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallax-wallpaper-test-'));
  h.db.mockImplementation(() => {
    throw new Error('No account database');
  });
  h.picker.mockReset();
});

afterEach(() => {
  expect(h.db).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

async function writeSceneFixture(sceneDir: string) {
  fs.mkdirSync(path.join(sceneDir, 'layers'), { recursive: true });
  const bg = await sharp({
    create: { width: 32, height: 18, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const fg = await sharp({
    create: { width: 32, height: 18, channels: 4, background: { r: 240, g: 120, b: 60, alpha: 0.5 } },
  })
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(sceneDir, 'layers', 'L1.png'), bg);
  fs.writeFileSync(path.join(sceneDir, 'layers', 'L2.png'), fg);
  const sceneFile = path.join(sceneDir, 'scene.json');
  fs.writeFileSync(
    sceneFile,
    JSON.stringify({
      width: 32,
      height: 18,
      focal_length: 1400,
      base_zoom: 1.1,
      camera: { amp_x: 24, amp_y: 12 },
      layers: [
        { file: 'layers/L1.png', z: 2200 },
        { file: 'layers/L2.png', z: 800 },
      ],
    }),
  );
  return sceneFile;
}

describe('custom parallax wallpaper import and GC', () => {
  it('ingests scene.json and multi-layer RGBA WebP assets, preserves them across GC, and cleans up on removal', async () => {
    const sceneDir = path.join(h.dir, 'my-scene');
    const sceneFile = await writeSceneFixture(sceneDir);
    h.picker.mockResolvedValue({ canceled: false, filePaths: [sceneFile] });

    expect(await importCustomWallpaper(parent)).toBe(true);
    const saved = customWallpaperStore.read();
    expect(isCustomWallpaperParallax(saved.url)).toBe(true);
    expect(saved.fallbackUrl).toMatch(/^cindy-media:\/\/client-wallpaper\/[0-9a-f]{64}\.webp$/);

    const storedSceneBytes = await readClientWallpaperFile(saved.url);
    expect(storedSceneBytes.mimeType).toBe('application/json');
    const storedScene = parseParallaxWallpaperScene(
      JSON.parse(storedSceneBytes.buffer.toString('utf8')),
      { fileMode: 'cindy-media' },
    );
    expect(storedScene).not.toBeNull();
    expect(storedScene!.layers).toHaveLength(2);
    expect(storedScene!.poster).toBe(saved.fallbackUrl);

    const layerTwo = await readClientWallpaperFile(storedScene!.layers[1].file);
    const layerTwoMeta = await sharp(layerTwo.buffer).metadata();
    expect(layerTwoMeta.format).toBe('webp');
    expect(layerTwoMeta.hasAlpha).toBe(true);

    const referenced = readReferencedClientWallpaperUrls();
    expect(referenced).toContain(saved.url);
    expect(referenced).toContain(saved.fallbackUrl);
    for (const layer of storedScene!.layers) {
      expect(referenced).toContain(layer.file);
    }

    await removeCustomWallpaper();
    const remaining = await listBlobFiles('client-wallpaper');
    expect(remaining.entries).toHaveLength(0);
  });

  it('rejects scene.json referencing paths outside the scene directory', async () => {
    const sceneDir = path.join(h.dir, 'bad-scene');
    fs.mkdirSync(sceneDir, { recursive: true });
    const sceneFile = path.join(sceneDir, 'scene.json');
    fs.writeFileSync(
      sceneFile,
      JSON.stringify({
        layers: [{ file: '../outside.webp', z: 1200 }],
      }),
    );
    h.picker.mockResolvedValue({ canceled: false, filePaths: [sceneFile] });

    await expect(importCustomWallpaper(parent)).rejects.toThrow('INVALID_PARAMS');
    const remaining = await listBlobFiles('client-wallpaper');
    expect(remaining.entries).toHaveLength(0);
  });
});
