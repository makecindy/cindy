import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Page } from 'playwright-core';
import sharp from 'sharp';
import {
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  PORTRAIT_FINGERPRINT_TABLE_VERSION,
  PORTRAIT_SIGNATURE_MAX_PIXELS,
  encodePortraitFingerprint,
  portraitDistance,
  portraitFingerprintSample,
  portraitPixelSignature,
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

export interface PortraitArtifact {
  readonly path: string;
  readonly contents: Buffer;
}

export interface PortraitCliOptions {
  readonly dryRun: boolean;
  readonly help: boolean;
}

export interface BrowserDiscoveryOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (candidate: string) => boolean;
  readonly bundledPath?: () => string | null;
}

export interface LegacyGalleryGeometry {
  readonly source: string;
  readonly columns: number;
  readonly count: number;
  readonly width: number;
  readonly height: number;
}

export interface ArtifactFileSystem {
  readonly readFile: (target: string) => Promise<Buffer>;
  readonly writeFile: (target: string, contents: Buffer) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly remove: (target: string) => Promise<void>;
}

export interface CommitArtifactsOptions {
  readonly dryRun: boolean;
  readonly fileSystem?: ArtifactFileSystem;
}

interface ArtifactSnapshot {
  readonly target: string;
  readonly previous: Buffer | null;
}

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const SDK_PATH = path.join(desktopRoot, 'src/renderer/vendor/cindy-avatars/cindy-avatars.js');
const GALLERY_PATH = 'apps/desktop/resources/teammate-portrait-gallery.png';
const CINDY_PATH = 'apps/desktop/src/renderer/assets/bot-presets/cindy.png';
const CINDY_COPIES = ['apps/desktop/resources/companion-preset-avatars/cindy.png'];
const MOBILE_CINDY_PATH = 'apps/mobile/assets/bot-presets/cindy.webp';
const MOBILE_PRESET_WEBP = { quality: 85, effort: 6 } as const;
const FINGERPRINTS_PATH = 'apps/desktop/src/renderer/features/bots/animated-avatar/portraitFingerprints.json';
const OUTPUT_PATHS = [GALLERY_PATH, CINDY_PATH, ...CINDY_COPIES, MOBILE_CINDY_PATH, FINGERPRINTS_PATH];
const PORTRAIT_BROWSER_ENV = 'PORTRAIT_BROWSER';
const WINDOWS_BROWSER_ROOTS: readonly (readonly [string, string | null])[] = [
  ['PROGRAMFILES', 'C:\\Program Files'],
  ['PROGRAMFILES(X86)', 'C:\\Program Files (x86)'],
  ['LOCALAPPDATA', null],
];
const WINDOWS_BROWSER_EXECUTABLES = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'];
const MACOS_BROWSER_EXECUTABLES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
const LINUX_BROWSER_EXECUTABLES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  '/snap/bin/chromium',
];
const USAGE = [
  'Usage: pnpm --dir apps/desktop portraits:render [--dry-run]',
  '',
  '  --dry-run  渲染整组图集、预设与指纹表但不写任何文件',
].join('\n');
const PORTRAIT_COUNT = 26;
const GALLERY_COLUMNS = 5;
const GALLERY_CELL = 314;
const PRESET_SIZE = 256;
const RENDER_SCALE = 2;
const LEGACY_EXPORT_SIZE = 256;
const LEGACY_NEAREST_LIMIT = 6;
const EDGE_RING_INNER = 0.9;
const EDGE_RING_OUTER = 0.96;
const LEGACY_GALLERIES: readonly LegacyGallery[] = [
  { source: 'gallery-26', rev: 'c63499e0b6', columns: 5, count: 26, sameIndex: true },
  { source: 'gallery-17', rev: '591145ffc7', columns: 4, count: 17, sameIndex: false },
];

function bundledChromiumPath(): string | null {
  try {
    return chromium.executablePath();
  } catch {
    return null;
  }
}

function windowsBrowserCandidates(env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  for (const [variable, fallback] of WINDOWS_BROWSER_ROOTS) {
    const root = env[variable] ?? fallback;
    if (!root) continue;
    for (const executable of WINDOWS_BROWSER_EXECUTABLES) candidates.push(path.win32.join(root, executable));
  }
  return candidates;
}

function systemBrowserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') return windowsBrowserCandidates(env);
  if (platform === 'linux') return [...LINUX_BROWSER_EXECUTABLES];
  return [...MACOS_BROWSER_EXECUTABLES];
}

export function resolveBrowserPath(options: BrowserDiscoveryOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const explicit = env[PORTRAIT_BROWSER_ENV];
  if (explicit) {
    if (!exists(explicit)) {
      throw new Error(`${PORTRAIT_BROWSER_ENV} 指向的浏览器不存在：${explicit}`);
    }
    return explicit;
  }
  const bundled = (options.bundledPath ?? bundledChromiumPath)();
  const candidates = [...(bundled ? [bundled] : []), ...systemBrowserCandidates(platform, env)];
  const found = candidates.find((candidate) => exists(candidate));
  if (found) return found;
  throw new Error(
    [
      '找不到可用的浏览器，两种配置方式任选其一：',
      `  - ${PORTRAIT_BROWSER_ENV}=<chrome / msedge / chromium 的可执行文件路径> pnpm --dir apps/desktop portraits:render`,
      '  - pnpm --dir apps/desktop exec playwright-core install chromium',
      `已尝试：${candidates.length === 0 ? '(无候选)' : candidates.join(', ')}`,
    ].join('\n'),
  );
}

export function parseCliArgs(argv: readonly string[]): PortraitCliOptions {
  let dryRun = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else throw new Error(`未知参数：${arg}\n\n${USAGE}`);
  }
  return { dryRun, help };
}

export function assertLegacyGallery(geometry: LegacyGalleryGeometry): void {
  const { source, columns, count, width, height } = geometry;
  if (count < 2 || count > PORTRAIT_COUNT) {
    throw new Error(`${source}: 历史图集应含 2〜${PORTRAIT_COUNT} 个形象，实际 ${count}`);
  }
  if (columns < 1) throw new Error(`${source}: 列数必须为正整数，实际 ${columns}`);
  const rows = Math.ceil((count - 1) / columns);
  if (rows !== columns) {
    throw new Error(`${source}: ${count} 个形象按 ${columns} 列切分需要 ${rows} 行，与正方形图集不符`);
  }
  if (Math.floor(width / columns) < 1 || Math.floor(height / columns) < 1) {
    throw new Error(`${source}: ${width}x${height} 放不下 ${columns}x${columns} 个单元`);
  }
}

async function imageSize(blob: Buffer, label: string): Promise<{ width: number; height: number }> {
  try {
    const metadata = await sharp(blob).metadata();
    return { width: metadata.width ?? 0, height: metadata.height ?? 0 };
  } catch (error) {
    throw new Error(`${label}: 无法解析为图片（${error instanceof Error ? error.message : String(error)}）`);
  }
}

async function validateLegacyInputs(): Promise<void> {
  for (const legacy of LEGACY_GALLERIES) {
    const cindy = await imageSize(gitBlob(legacy.rev, CINDY_PATH), `${legacy.source}@${legacy.rev} ${CINDY_PATH}`);
    if (cindy.width <= 0 || cindy.height <= 0) {
      throw new Error(`${legacy.source}@${legacy.rev}: Cindy 形象尺寸无效 ${cindy.width}x${cindy.height}`);
    }
    const gallery = await imageSize(gitBlob(legacy.rev, GALLERY_PATH), `${legacy.source}@${legacy.rev} ${GALLERY_PATH}`);
    assertLegacyGallery({ source: legacy.source, columns: legacy.columns, count: legacy.count, ...gallery });
  }
}

export async function validateInputs(): Promise<void> {
  const sdk = await readFile(SDK_PATH, 'utf8');
  if (!sdk.trim()) throw new Error(`头像引擎为空：${SDK_PATH}`);
  await validateLegacyInputs();
  for (const target of OUTPUT_PATHS) {
    const directory = path.dirname(path.join(repoRoot, target));
    if (!existsSync(directory)) throw new Error(`输出目录不存在：${directory}`);
  }
}

export function nodeArtifactFileSystem(): ArtifactFileSystem {
  return {
    readFile: (target) => readFile(target),
    writeFile: (target, contents) => writeFile(target, contents),
    rename: (from, to) => rename(from, to),
    remove: (target) => rm(target, { force: true }),
  };
}

async function discardStaged(fileSystem: ArtifactFileSystem, staged: readonly { readonly temp: string }[]): Promise<void> {
  await Promise.all(staged.map(({ temp }) => fileSystem.remove(temp)));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : null;
}

async function snapshotArtifact(fileSystem: ArtifactFileSystem, target: string): Promise<ArtifactSnapshot> {
  try {
    return { target, previous: await fileSystem.readFile(target) };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { target, previous: null };
    throw new Error(
      `无法读取输出路径 ${target} 的原有内容（${errorCode(error) ?? 'unknown'}），已在写盘前停止：${describeError(error)}`,
    );
  }
}

async function restoreArtifacts(fileSystem: ArtifactFileSystem, written: readonly ArtifactSnapshot[]): Promise<string[]> {
  const failures: string[] = [];
  for (const { target, previous } of [...written].reverse()) {
    try {
      if (previous === null) await fileSystem.remove(target);
      else await fileSystem.writeFile(target, previous);
    } catch (error) {
      failures.push(`${target}: ${describeError(error)}`);
    }
  }
  return failures;
}

export async function commitArtifacts(
  root: string,
  artifacts: readonly PortraitArtifact[],
  options: CommitArtifactsOptions,
): Promise<void> {
  if (options.dryRun) return;
  const fileSystem = options.fileSystem ?? nodeArtifactFileSystem();
  const targets = artifacts.map((artifact) => path.join(root, artifact.path));
  const snapshots: ArtifactSnapshot[] = [];
  for (const target of targets) snapshots.push(await snapshotArtifact(fileSystem, target));
  const staged = targets.map((target) => ({ target, temp: `${target}.staged-${process.pid}` }));
  try {
    for (let index = 0; index < staged.length; index += 1) {
      await fileSystem.writeFile(staged[index].temp, artifacts[index].contents);
    }
  } catch (error) {
    await discardStaged(fileSystem, staged);
    throw error;
  }
  const written: ArtifactSnapshot[] = [];
  for (let index = 0; index < staged.length; index += 1) {
    const { temp, target } = staged[index];
    try {
      await fileSystem.rename(temp, target);
      written.push(snapshots[index]);
    } catch (error) {
      await discardStaged(fileSystem, staged.slice(index));
      const failures = await restoreArtifacts(fileSystem, written);
      if (failures.length > 0) throw new Error(`${describeError(error)}\n已写入的产物无法回滚，需人工处理：${failures.join('; ')}`);
      throw error;
    }
  }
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

interface LegacySignatureRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

async function legacyExportBytes(page: Page, image: Buffer, columns: number, cell: number | null): Promise<Buffer> {
  const dataUrl = await page.evaluate(
    async ({ imageUrl, columns: columnCount, cell: cellIndex, size }) => {
      const source = new Image();
      source.src = imageUrl;
      await source.decode();
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Portrait export unavailable');
      if (cellIndex === null) {
        context.drawImage(source, 0, 0, source.width, source.height, 0, 0, size, size);
      } else {
        context.drawImage(
          source,
          ((cellIndex % columnCount) * source.width) / columnCount,
          (Math.floor(cellIndex / columnCount) * source.height) / columnCount,
          source.width / columnCount,
          source.height / columnCount,
          0,
          0,
          size,
          size,
        );
      }
      return canvas.toDataURL('image/png');
    },
    {
      imageUrl: `data:image/png;base64,${image.toString('base64')}`,
      columns,
      cell,
      size: LEGACY_EXPORT_SIZE,
    },
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

async function legacyDecodedRgba(page: Page, image: Buffer): Promise<LegacySignatureRgba | null> {
  const decoded = await page.evaluate(async (imageUrl) => {
    const blob = await (await fetch(imageUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const width = bitmap.width;
      const height = bitmap.height;
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, width, height);
      let binary = '';
      for (let index = 0; index < data.length; index += 8192) {
        binary += String.fromCharCode(...data.subarray(index, index + 8192));
      }
      return { width, height, base64: btoa(binary) };
    } finally {
      bitmap.close();
    }
  }, `data:image/png;base64,${image.toString('base64')}`);
  if (!decoded || decoded.width * decoded.height > PORTRAIT_SIGNATURE_MAX_PIXELS) return null;
  return { width: decoded.width, height: decoded.height, rgba: Uint8ClampedArray.from(Buffer.from(decoded.base64, 'base64')) };
}

async function legacyDefaultPortraitBytes(gallery: Buffer, columns: number, cell: number): Promise<Buffer> {
  const meta = await sharp(gallery).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const left = Math.floor(((cell % columns) * width) / columns);
  const top = Math.floor((Math.floor(cell / columns) * height) / columns);
  return sharp(gallery)
    .extract({
      left,
      top,
      width: Math.floor((((cell % columns) + 1) * width) / columns) - left,
      height: Math.floor(((Math.floor(cell / columns) + 1) * height) / columns) - top,
    })
    .resize(LEGACY_EXPORT_SIZE, LEGACY_EXPORT_SIZE)
    .png()
    .toBuffer();
}

async function legacySignatureOf(page: Page, image: Buffer): Promise<string | null> {
  const decoded = await legacyDecodedRgba(page, image);
  if (!decoded) return null;
  return portraitPixelSignature(decoded.width, decoded.height, decoded.rgba);
}

async function legacySignatures(executable: string): Promise<Map<string, readonly string[]>> {
  const signatures = new Map<string, readonly string[]>();
  const browser = await chromium.launch({ executablePath: executable });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><body></body></html>');
    for (const legacy of LEGACY_GALLERIES) {
      const gallery = gitBlob(legacy.rev, GALLERY_PATH);
      const cells = await galleryCells(gallery, legacy.columns, legacy.count);
      for (const [cell, image] of cells.entries()) {
        const picker = await legacySignatureOf(page, await legacyExportBytes(page, image, legacy.columns, cell));
        const fallback = await legacySignatureOf(page, await legacyDefaultPortraitBytes(gallery, legacy.columns, cell));
        const legacyIndex = cell + 1;
        const collected = [picker, fallback].filter((value): value is string => value !== null);
        if (collected.length > 0) signatures.set(`${legacy.source}#${legacyIndex}`, collected);
      }
      if (legacy.sameIndex) {
        const cindy = await legacySignatureOf(page, await legacyExportBytes(page, gitBlob(legacy.rev, CINDY_PATH), legacy.columns, null));
        if (cindy) signatures.set(`${legacy.source}#0`, [cindy]);
      }
    }
  } finally {
    await browser.close();
  }
  return signatures;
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

async function renderPortraits(executable: string): Promise<Buffer[]> {
  const sdk = await readFile(SDK_PATH, 'utf8');
  const browser = await chromium.launch({ executablePath: executable });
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

async function buildGallery(portraits: readonly Buffer[]): Promise<{ gallery: Buffer; cells: Buffer[] }> {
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
  return { gallery, cells };
}

async function buildCindyPreset(portrait: Buffer): Promise<Buffer> {
  return sharp(portrait).resize(PRESET_SIZE, PRESET_SIZE, { kernel: 'lanczos3' }).png({ compressionLevel: 9 }).toBuffer();
}

async function buildArtifacts(
  portraits: readonly Buffer[],
  previous: readonly { index: number; coarse: Uint8Array }[],
  executable: string,
): Promise<{ artifacts: PortraitArtifact[]; entries: PortraitFingerprintEntry[] }> {
  const { gallery, cells } = await buildGallery(portraits);
  const preset = await buildCindyPreset(portraits[0]);
  const rendered = await Promise.all([preset, ...cells].map(fingerprintOf));
  const entries = rendered.map((sample, index) => portraitEntry(index, 'animated', sample));
  entries.push(...(await legacyEntries(previous, await legacySignatures(executable))));
  const table: PortraitFingerprintTable = { version: PORTRAIT_FINGERPRINT_TABLE_VERSION, entries };
  return {
    artifacts: [
      { path: GALLERY_PATH, contents: gallery },
      { path: CINDY_PATH, contents: preset },
      ...CINDY_COPIES.map((target) => ({ path: target, contents: preset })),
      { path: MOBILE_CINDY_PATH, contents: await sharp(preset).webp(MOBILE_PRESET_WEBP).toBuffer() },
      { path: FINGERPRINTS_PATH, contents: Buffer.from(`${JSON.stringify(table, null, 2)}\n`, 'utf8') },
    ],
    entries,
  };
}

async function legacyEntries(
  current: readonly { index: number; coarse: Uint8Array }[],
  signatures: ReadonlyMap<string, readonly string[]>,
): Promise<PortraitFingerprintEntry[]> {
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
      const signed = signatures.get(`${legacy.source}#${legacyIndex}`);
      const entry = portraitEntry(index, legacy.source, sample);
      entries.push(signed && signed.length > 0 ? { ...entry, signatures: signed } : entry);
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

async function main(argv: readonly string[]): Promise<void> {
  const options = parseCliArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const executable = resolveBrowserPath();
  await validateInputs();
  const sameIndexLegacy = LEGACY_GALLERIES.find((legacy) => legacy.sameIndex);
  const previous = sameIndexLegacy
    ? await Promise.all(
        [gitBlob(sameIndexLegacy.rev, CINDY_PATH), ...(await galleryCells(gitBlob(sameIndexLegacy.rev, GALLERY_PATH), sameIndexLegacy.columns, sameIndexLegacy.count))].map(
          async (image, index) => ({ index, ...(await fingerprintOf(image)) }),
        ),
      )
    : [];
  const portraits = await renderPortraits(executable);
  const { artifacts, entries } = await buildArtifacts(portraits, previous, executable);
  await commitArtifacts(repoRoot, artifacts, { dryRun: options.dryRun });
  process.stdout.write(
    `rendered ${portraits.length} portraits, ${entries.length} fingerprints; ${options.dryRun ? 'dry run, no files written' : `wrote ${artifacts.length} files`}\n`,
  );
  if (options.dryRun) {
    for (const artifact of artifacts) process.stdout.write(`  ${artifact.path} ${artifact.contents.length} bytes\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
