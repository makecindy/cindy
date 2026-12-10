import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import {
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  PORTRAIT_FINGERPRINT_TABLE_VERSION,
  encodePortraitFingerprint,
  portraitDistance,
  portraitFingerprintSample,
  type PortraitFingerprintEntry,
  type PortraitFingerprintSample,
  type PortraitFingerprintTable,
} from '../src/shared/companionPortraitFingerprint';

interface LegacyGallery {
  source: string;
  rev: string;
  columns: number;
  count: number;
  sameIndex: boolean;
}

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const SDK_PATH = path.join(desktopRoot, 'src/renderer/vendor/cindy-avatars/cindy-avatars.js');
const GALLERY_PATH = 'apps/desktop/resources/teammate-portrait-gallery.png';
const CINDY_PATH = 'apps/desktop/src/renderer/assets/bot-presets/cindy.png';
const CINDY_COPIES = ['apps/desktop/resources/companion-preset-avatars/cindy.png', 'apps/mobile/assets/bot-presets/cindy.png'];
const FINGERPRINTS_PATH = 'apps/desktop/src/renderer/features/bots/animated-avatar/portraitFingerprints.json';
const PORTRAIT_COUNT = 26;
const GALLERY_COLUMNS = 5;
const GALLERY_CELL = 314;
const PRESET_SIZE = 256;
const RENDER_SCALE = 2;
const LEGACY_NEAREST_LIMIT = 6;
const EDGE_RING_INNER = 0.9;
const EDGE_RING_OUTER = 0.96;
const LEGACY_GALLERIES: readonly LegacyGallery[] = [
  { source: 'gallery-26', rev: 'c63499e0b6', columns: 5, count: 26, sameIndex: true },
  { source: 'gallery-17', rev: '591145ffc7', columns: 4, count: 17, sameIndex: false },
];

function browserPath(): string {
  const explicit = process.env.PORTRAIT_BROWSER;
  if (explicit) return explicit;
  const bundled = chromium.executablePath();
  if (existsSync(bundled)) return bundled;
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (existsSync(chrome)) return chrome;
  throw new Error('Browser not found: set PORTRAIT_BROWSER');
}

function gitBlob(rev: string, file: string): Buffer {
  return execFileSync('git', ['show', `${rev}:${file}`], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
}

async function fingerprintOf(image: Buffer): Promise<PortraitFingerprintSample> {
  const { data, info } = await sharp(image)
    .resize(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return portraitFingerprintSample(data, info.width, info.height);
}

function portraitEntry(index: number, source: string, sample: PortraitFingerprintSample): PortraitFingerprintEntry {
  return {
    index,
    source,
    fingerprint: encodePortraitFingerprint(sample.coarse),
    detail: encodePortraitFingerprint(sample.detail),
  };
}

async function galleryCells(gallery: Buffer, columns: number, count: number): Promise<Buffer[]> {
  const meta = await sharp(gallery).metadata();
  const cellWidth = Math.floor((meta.width ?? 0) / columns);
  const cellHeight = Math.floor((meta.height ?? 0) / columns);
  return Promise.all(
    Array.from({ length: count - 1 }, (_, cell) =>
      sharp(gallery)
        .extract({ left: (cell % columns) * cellWidth, top: Math.floor(cell / columns) * cellHeight, width: cellWidth, height: cellHeight })
        .png()
        .toBuffer(),
    ),
  );
}

async function edgeColor(portrait: Buffer): Promise<{ r: number; g: number; b: number }> {
  const { data, info } = await sharp(portrait).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const center = info.width / 2;
  const totals = [0, 0, 0];
  let count = 0;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const radius = Math.hypot(x + 0.5 - center, y + 0.5 - center) / center;
      const offset = (y * info.width + x) * 4;
      if (radius < EDGE_RING_INNER || radius > EDGE_RING_OUTER || data[offset + 3] < 255) continue;
      totals[0] += data[offset];
      totals[1] += data[offset + 1];
      totals[2] += data[offset + 2];
      count += 1;
    }
  }
  if (count === 0) return { r: 255, g: 255, b: 255 };
  return { r: Math.round(totals[0] / count), g: Math.round(totals[1] / count), b: Math.round(totals[2] / count) };
}

async function opaquePortrait(portrait: Buffer): Promise<Buffer> {
  return sharp(portrait).flatten({ background: await edgeColor(portrait) }).png().toBuffer();
}

async function renderPortraits(): Promise<Buffer[]> {
  const sdk = await readFile(SDK_PATH, 'utf8');
  const browser = await chromium.launch({ executablePath: browserPath() });
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 640 }, deviceScaleFactor: RENDER_SCALE });
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:transparent"><div id="stage" style="width:${GALLERY_CELL}px;height:${GALLERY_CELL}px"></div></body></html>`,
    );
    await page.addScriptTag({
      type: 'module',
      content: `${sdk}\nwindow.portraitSdk = { PARTNER_BY_CLIENT_INDEX, createCindyAvatarHub };`,
    });
    await page.waitForFunction(() => 'portraitSdk' in window);
    const portraits: Buffer[] = [];
    for (let index = 0; index < PORTRAIT_COUNT; index++) {
      await page.evaluate((portraitIndex) => {
        const sdkApi = (window as unknown as { portraitSdk: { PARTNER_BY_CLIENT_INDEX: Record<number, string>; createCindyAvatarHub: (options: object) => { mount: (host: Element, id: string, options: object) => unknown; destroy: () => void } } }).portraitSdk;
        const stage = document.getElementById('stage');
        const partnerId = sdkApi.PARTNER_BY_CLIENT_INDEX[portraitIndex];
        if (!stage || !partnerId) throw new Error(`No partner for portrait ${portraitIndex}`);
        const hub = sdkApi.createCindyAvatarHub({ parallax: false, pauseWhenHidden: false });
        hub.mount(stage, partnerId, { mode: 'live', pokeOnClick: false });
        hub.destroy();
      }, index);
      portraits.push(await opaquePortrait(await page.locator('#stage').screenshot({ omitBackground: true })));
    }
    return portraits;
  } finally {
    await browser.close();
  }
}

async function writeGallery(portraits: Buffer[]): Promise<Buffer[]> {
  const cells = await Promise.all(
    portraits.slice(1).map((portrait) =>
      sharp(portrait).resize(GALLERY_CELL, GALLERY_CELL, { kernel: 'lanczos3' }).png().toBuffer(),
    ),
  );
  const side = GALLERY_COLUMNS * GALLERY_CELL;
  const gallery = await sharp({ create: { width: side, height: side, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(cells.map((input, cell) => ({ input, left: (cell % GALLERY_COLUMNS) * GALLERY_CELL, top: Math.floor(cell / GALLERY_COLUMNS) * GALLERY_CELL })))
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();
  await writeFile(path.join(repoRoot, GALLERY_PATH), gallery);
  return cells;
}

async function writeCindyPreset(portrait: Buffer): Promise<Buffer> {
  const preset = await sharp(portrait).resize(PRESET_SIZE, PRESET_SIZE, { kernel: 'lanczos3' }).png({ compressionLevel: 9 }).toBuffer();
  for (const target of [CINDY_PATH, ...CINDY_COPIES]) await writeFile(path.join(repoRoot, target), preset);
  return preset;
}

async function legacyEntries(current: readonly { index: number; coarse: Uint8Array }[]): Promise<PortraitFingerprintEntry[]> {
  const entries: PortraitFingerprintEntry[] = [];
  for (const legacy of LEGACY_GALLERIES) {
    const cindy = await fingerprintOf(gitBlob(legacy.rev, CINDY_PATH));
    const cells = await galleryCells(gitBlob(legacy.rev, GALLERY_PATH), legacy.columns, legacy.count);
    const samples = [cindy, ...(await Promise.all(cells.map(fingerprintOf)))];
    samples.forEach((sample, legacyIndex) => {
      const index = legacy.sameIndex ? legacyIndex : nearestIndex(sample, current);
      if (index === null) {
        process.stdout.write(`skip ${legacy.source}#${legacyIndex}: no confident match\n`);
        return;
      }
      entries.push(portraitEntry(index, legacy.source, sample));
    });
  }
  return entries;
}

function nearestIndex(sample: PortraitFingerprintSample, references: readonly { index: number; coarse: Uint8Array }[]): number | null {
  const ranked = references
    .map((reference) => ({ index: reference.index, distance: portraitDistance(sample.coarse, reference.coarse) }))
    .sort((left, right) => left.distance - right.distance);
  process.stdout.write(
    `nearest ${ranked.slice(0, 2).map((item) => `#${item.index}@${item.distance.toFixed(1)}`).join(' ')}\n`,
  );
  return ranked[0] && ranked[0].distance <= LEGACY_NEAREST_LIMIT ? ranked[0].index : null;
}

async function main(): Promise<void> {
  const sameIndexLegacy = LEGACY_GALLERIES.find((legacy) => legacy.sameIndex);
  const previous = sameIndexLegacy
    ? await Promise.all(
        [gitBlob(sameIndexLegacy.rev, CINDY_PATH), ...(await galleryCells(gitBlob(sameIndexLegacy.rev, GALLERY_PATH), sameIndexLegacy.columns, sameIndexLegacy.count))].map(
          async (image, index) => ({ index, ...(await fingerprintOf(image)) }),
        ),
      )
    : [];
  const portraits = await renderPortraits();
  const cells = await writeGallery(portraits);
  const preset = await writeCindyPreset(portraits[0]);
  const rendered = await Promise.all([preset, ...cells].map(fingerprintOf));
  const entries = rendered.map((sample, index) => portraitEntry(index, 'animated', sample));
  entries.push(...(await legacyEntries(previous)));
  const table: PortraitFingerprintTable = { version: PORTRAIT_FINGERPRINT_TABLE_VERSION, entries };
  await writeFile(path.join(repoRoot, FINGERPRINTS_PATH), `${JSON.stringify(table, null, 2)}\n`);
  process.stdout.write(`rendered ${portraits.length} portraits, ${entries.length} fingerprints\n`);
}

await main();
